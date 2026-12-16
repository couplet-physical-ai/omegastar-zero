//! Runs the background steps in order, each as soon as the steps it depends on are done.

use std::collections::HashMap;
use std::future::Future;

use omz_core::config::RuntimeKind;
use omz_core::{Config, Error, settings};
use omz_runtime::{Backend, ImageState, Policy, Runtime, images};
use tracing::info;

use crate::machine::{Setup, Start};
use crate::podman::{PullProgress, exists, pull_api, pull_cli};
use crate::registry::layer_sizes;
use crate::serverfile::{KEYCLOAK_URL, VAULT_URL, ZULIP_URL, save_domain};
use crate::services::{self, Bundled, may_manage, wait_healthy};
use crate::state::{Status, StepId};
use crate::{SetupError, peers};

/// Settings key the chat module reads Zulip's `EXTERNAL_HOST` from.
pub const CHAT_EXTERNAL_HOST: &str = "chat.external_host";

/// Which background steps may start, given the step statuses.
pub(crate) fn runnable(status: impl Fn(StepId) -> Status, domain: Option<&str>) -> Vec<StepId> {
    let done = |id| status(id) == Status::Done;
    let ready = [
        (StepId::Images, true),
        (
            StepId::Keycloak,
            done(StepId::Database) && done(StepId::Images),
        ),
        (
            StepId::Vaultwarden,
            done(StepId::Database) && done(StepId::Images),
        ),
        (
            StepId::Zulip,
            done(StepId::Database) && done(StepId::Images),
        ),
        (StepId::Identity, done(StepId::Keycloak)),
        (
            StepId::Passwords,
            done(StepId::Vaultwarden) && done(StepId::Identity),
        ),
        (StepId::Chat, done(StepId::Zulip) && done(StepId::Identity)),
        (
            StepId::Domain,
            domain.is_some() && done(StepId::Passwords) && done(StepId::Chat),
        ),
    ];
    ready
        .into_iter()
        .filter(|(id, ready)| *ready && status(*id) == Status::Pending)
        .map(|(id, _)| id)
        .collect()
}

/// Starts every runnable step, then waits to be woken by a finished step or new input. Never returns.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(setup: Setup) {
    loop {
        let state = setup.state();
        for id in runnable(|id| state.status(id), setup.chosen_domain().as_deref()) {
            match id {
                StepId::Images => launch(&setup, id, images),
                StepId::Keycloak => launch(&setup, id, keycloak),
                StepId::Vaultwarden => launch(&setup, id, vaultwarden),
                StepId::Zulip => launch(&setup, id, zulip),
                StepId::Identity => launch(&setup, id, identity),
                StepId::Passwords => launch(&setup, id, passwords),
                StepId::Chat => launch(&setup, id, chat),
                StepId::Domain => launch(&setup, id, domain),
                StepId::Database | StepId::Sso | StepId::Admin => {}
            }
        }
        setup.woken().await;
    }
}

#[cfg_attr(test, mutants::skip)]
fn launch<F, Fut>(setup: &Setup, id: StepId, work: F)
where
    F: FnOnce(Setup) -> Fut + Send + 'static,
    Fut: Future<Output = Result<String, SetupError>> + Send + 'static,
{
    if !setup.begin(id, Start::Pending) {
        return;
    }
    let setup = setup.clone();
    tokio::spawn(async move {
        let outcome = work(setup.clone()).await;
        setup.settle(id, outcome.as_deref()).await;
    });
}

fn percent(done: u64, total: u64) -> u8 {
    if total == 0 {
        return 0;
    }
    u8::try_from((done.saturating_mul(100) / total).min(100)).unwrap_or(100)
}

fn megabytes(bytes: u64) -> u64 {
    bytes.div_ceil(1_000_000)
}

fn short_name(reference: &str) -> &str {
    let name = reference.rsplit('/').next().unwrap_or(reference);
    name.split(':').next().unwrap_or(name)
}

#[cfg_attr(test, mutants::skip)]
async fn images(setup: Setup) -> Result<String, SetupError> {
    let config = setup.app().config();
    may_manage(config)?;
    match config.runtime.kind {
        RuntimeKind::Podman => podman_images(&setup).await,
        RuntimeKind::K3s => k3s_images(&setup, &Runtime::from_config(config)).await,
    }
}

/// Pulls the images ahead on a K3s node; elsewhere the node pulls each when its pod starts.
#[cfg_attr(test, mutants::skip)]
async fn k3s_images(setup: &Setup, runtime: &Runtime) -> Result<String, SetupError> {
    let mut pulled = 0;
    let mut by_cluster = 0;
    for (done, image) in images::BUNDLED.iter().enumerate() {
        let count = u64::try_from(done).unwrap_or(0);
        let detail = format!("{} on the K3s node", short_name(image));
        setup.progress(StepId::Images, percent(count, 6), &detail);
        match runtime.ensure_image(image).await? {
            ImageState::Pulled => pulled += 1,
            ImageState::ByCluster => by_cluster += 1,
            ImageState::Present => {}
        }
    }
    Ok(k3s_images_detail(pulled, by_cluster))
}

fn k3s_images_detail(pulled: usize, by_cluster: usize) -> String {
    if by_cluster > 0 {
        format!("{by_cluster} images left for the K3s node to pull")
    } else {
        format!("{pulled} images pulled on the K3s node")
    }
}

#[cfg_attr(test, mutants::skip)]
async fn podman_images(setup: &Setup) -> Result<String, SetupError> {
    let mut plans: Vec<(&str, HashMap<String, u64>)> = Vec::new();
    for image in images::BUNDLED {
        if !exists("image", image).await? {
            plans.push((image, layer_sizes(image).await));
        }
    }
    if plans.is_empty() {
        return Ok("all images present".to_owned());
    }
    let count = plans.len();
    let total: u64 = plans
        .iter()
        .map(|(_, sizes)| sizes.values().sum::<u64>())
        .sum();
    let mut finished = 0;
    for (image, sizes) in plans {
        finished += pull(setup, image, sizes, finished, total).await?;
    }
    Ok(format!("{count} images, {} MB", megabytes(total)))
}

/// Pulls one image, reporting the bytes of all images so far against `total`. Returns the image's size.
#[cfg_attr(test, mutants::skip)]
async fn pull(
    setup: &Setup,
    image: &str,
    sizes: HashMap<String, u64>,
    before: u64,
    total: u64,
) -> Result<u64, SetupError> {
    let mut progress = PullProgress::new(sizes);
    let name = short_name(image);
    let report = |progress: &PullProgress| {
        let detail = format!(
            "{name} {} of {} MB",
            megabytes(progress.fetched()),
            megabytes(progress.total())
        );
        setup.progress(
            StepId::Images,
            percent(before + progress.fetched(), total),
            &detail,
        );
    };
    report(&progress);
    let pulled = pull_api(image, |event| {
        progress.apply(event);
        report(&progress);
    })
    .await;
    if let Err(SetupError::PodmanApi(error)) = &pulled {
        info!(%error, image, "podman API unavailable, pulling with the CLI");
        pull_cli(image).await?;
    } else {
        pulled?;
    }
    Ok(progress.total())
}

/// Starts `service` as `policy` says, reporting progress on `step`, and waits for its health check.
#[cfg_attr(test, mutants::skip)]
async fn start(
    setup: &Setup,
    step: StepId,
    service: Bundled,
    policy: Policy,
) -> Result<String, SetupError> {
    let config = setup.app().config();
    may_manage(config)?;
    let mut env = setup.service_env()?;
    if service == Bundled::Zulip {
        env.push = peers::chat_push_env(setup.app()).await?;
    }
    services::start(config, service, &env, policy).await?;
    setup.progress(step, 50, "waiting for the health check");
    wait_healthy(setup.app().http(), config, service).await?;
    if service == Bundled::Zulip {
        zulip_started(setup, &env.public.host).await?;
    }
    Ok(format!("healthy at {}", service_url(config, service)))
}

/// Where the daemon reaches `service`.
fn service_url(config: &Config, service: Bundled) -> &str {
    match service {
        Bundled::Keycloak => config.keycloak.url.as_deref().unwrap_or(KEYCLOAK_URL),
        Bundled::Vaultwarden => config.vault.url.as_deref().unwrap_or(VAULT_URL),
        Bundled::Zulip => config.zulip.url.as_deref().unwrap_or(ZULIP_URL),
    }
}

/// Zulip's first migration sets the role's default `search_path`; undo it so the role's other users keep theirs.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn zulip_started(setup: &Setup, external_host: &str) -> Result<(), SetupError> {
    let pool = setup.app().db()?.pool();
    sqlx::query("ALTER ROLE CURRENT_USER RESET search_path")
        .execute(pool)
        .await
        .map_err(Error::Db)?;
    settings::set(pool, CHAT_EXTERNAL_HOST, &external_host).await?;
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
async fn keycloak(setup: Setup) -> Result<String, SetupError> {
    start(
        &setup,
        StepId::Keycloak,
        Bundled::Keycloak,
        Policy::IfStopped,
    )
    .await
}

#[cfg_attr(test, mutants::skip)]
async fn vaultwarden(setup: Setup) -> Result<String, SetupError> {
    let step = StepId::Vaultwarden;
    start(&setup, step, Bundled::Vaultwarden, Policy::IfStopped).await
}

#[cfg_attr(test, mutants::skip)]
async fn zulip(setup: Setup) -> Result<String, SetupError> {
    start(&setup, StepId::Zulip, Bundled::Zulip, Policy::IfStopped).await
}

#[cfg_attr(test, mutants::skip)]
async fn identity(setup: Setup) -> Result<String, SetupError> {
    let url = setup.public().base_url;
    peers::set_public_url(setup.app(), &url).await?;
    peers::identity_bootstrap(setup.app()).await?;
    Ok(format!("sign-in at {url}"))
}

#[cfg_attr(test, mutants::skip)]
async fn passwords(setup: Setup) -> Result<String, SetupError> {
    peers::vault_bootstrap(setup.app()).await?;
    Ok("vault ready".to_owned())
}

#[cfg_attr(test, mutants::skip)]
async fn chat(setup: Setup) -> Result<String, SetupError> {
    peers::chat_bootstrap(setup.app()).await?;
    Ok("chat realm ready".to_owned())
}

/// Moves every public URL to the domain and starts getting its certificate.
#[cfg_attr(test, mutants::skip)]
async fn domain(setup: Setup) -> Result<String, SetupError> {
    let Some(domain) = setup.chosen_domain() else {
        return Ok("skipped".to_owned());
    };
    save_domain(setup.config_path(), &domain)?;
    setup.announce_domain(&domain);
    setup.tls().resolver().set_domain(Some(domain.clone()));
    let url = setup.public().base_url;
    peers::set_public_url(setup.app(), &url).await?;
    setup.progress(StepId::Domain, 30, "restarting Vaultwarden");
    start(
        &setup,
        StepId::Domain,
        Bundled::Vaultwarden,
        Policy::IfChanged,
    )
    .await?;
    setup.progress(StepId::Domain, 60, "restarting Zulip");
    start(&setup, StepId::Domain, Bundled::Zulip, Policy::IfChanged).await?;
    Ok(format!("{url}; certificate requested from Let's Encrypt"))
}

#[cfg(test)]
mod tests {
    use omz_core::Config;

    use super::{k3s_images_detail, megabytes, percent, runnable, service_url, short_name};
    use crate::services::Bundled;
    use crate::state::{Status, StepId};

    #[test]
    fn step_details_name_where_the_services_are() {
        let mut config = Config::default();
        assert_eq!(
            service_url(&config, Bundled::Keycloak),
            "http://127.0.0.1:8180/kc"
        );
        assert_eq!(
            service_url(&config, Bundled::Vaultwarden),
            "http://127.0.0.1:8280/vault"
        );
        assert_eq!(
            service_url(&config, Bundled::Zulip),
            "http://127.0.0.1:8380"
        );
        config.keycloak.url = Some("http://10.43.0.6:8180/kc".to_owned());
        config.vault.url = Some("http://10.43.0.7:8280/vault".to_owned());
        config.zulip.url = Some("http://10.43.0.8".to_owned());
        assert_eq!(
            service_url(&config, Bundled::Keycloak),
            "http://10.43.0.6:8180/kc"
        );
        assert_eq!(
            service_url(&config, Bundled::Vaultwarden),
            "http://10.43.0.7:8280/vault"
        );
        assert_eq!(service_url(&config, Bundled::Zulip), "http://10.43.0.8");
        assert_eq!(k3s_images_detail(6, 0), "6 images pulled on the K3s node");
        assert_eq!(
            k3s_images_detail(0, 6),
            "6 images left for the K3s node to pull"
        );
    }

    fn statuses(done: &[StepId]) -> impl Fn(StepId) -> Status {
        let done = done.to_vec();
        move |id| {
            if done.contains(&id) {
                Status::Done
            } else {
                Status::Pending
            }
        }
    }

    #[test]
    fn images_pull_before_the_database_is_known() {
        assert_eq!(runnable(statuses(&[]), None), [StepId::Images]);
        assert_eq!(
            runnable(statuses(&[StepId::Images]), None),
            Vec::<StepId>::new()
        );
        assert_eq!(
            runnable(statuses(&[StepId::Database]), None),
            [StepId::Images]
        );
    }

    #[test]
    fn services_start_together_then_bootstrap_follows_each() {
        let base = [StepId::Images, StepId::Database];
        assert_eq!(
            runnable(statuses(&base), None),
            [StepId::Keycloak, StepId::Vaultwarden, StepId::Zulip]
        );
        let kc = [
            &base[..],
            &[StepId::Keycloak, StepId::Vaultwarden, StepId::Zulip],
        ]
        .concat();
        assert_eq!(runnable(statuses(&kc), None), [StepId::Identity]);
        let identity = [&kc[..], &[StepId::Identity]].concat();
        assert_eq!(
            runnable(statuses(&identity), None),
            [StepId::Passwords, StepId::Chat]
        );
        let only_vault = [
            &base[..],
            &[StepId::Keycloak, StepId::Vaultwarden, StepId::Identity],
        ]
        .concat();
        assert_eq!(
            runnable(statuses(&only_vault), None),
            [StepId::Zulip, StepId::Passwords]
        );
    }

    #[test]
    fn the_domain_step_waits_for_bootstrap_and_a_chosen_domain() {
        let all = [
            StepId::Images,
            StepId::Database,
            StepId::Keycloak,
            StepId::Vaultwarden,
            StepId::Zulip,
            StepId::Identity,
            StepId::Passwords,
            StepId::Chat,
        ];
        assert_eq!(runnable(statuses(&all), None), []);
        assert_eq!(
            runnable(statuses(&all), Some("work.example.com")),
            [StepId::Domain]
        );
        assert!(
            runnable(statuses(&all[..7]), Some("work.example.com"))
                .iter()
                .all(|id| *id != StepId::Domain)
        );
        let failed = |id| {
            if id == StepId::Images {
                Status::Failed
            } else {
                Status::Pending
            }
        };
        assert_eq!(runnable(failed, None), []);
    }

    #[test]
    fn progress_numbers() {
        assert_eq!(percent(0, 0), 0);
        assert_eq!(percent(50, 200), 25);
        assert_eq!(percent(300, 200), 100);
        assert_eq!(megabytes(0), 0);
        assert_eq!(megabytes(1), 1);
        assert_eq!(megabytes(974_000_000), 974);
        assert_eq!(
            short_name("docker.io/zulip/docker-zulip:11.6-0"),
            "docker-zulip"
        );
        assert_eq!(short_name("redis"), "redis");
    }
}
