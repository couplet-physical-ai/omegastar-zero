//! Brings the bundled services in line with the current config and release when the server starts ready,
//! and whenever the config changes: identity roles for modules added since, pinned images, the domain,
//! public URLs, secrets and the push bouncer.

use std::time::Duration;

use omz_runtime::{Applied, Policy};
use tokio::time::sleep;
use tracing::{info, warn};

use crate::driver::zulip_started;
use crate::machine::Setup;
use crate::services::{self, Bundled, ServiceEnv, may_manage, wait_healthy};
use crate::{SetupError, peers, runtime_api};

/// How often the start-up reconcile is tried, and how long apart:
/// the runtime may still be starting, as when K3s restarts with the server.
const ATTEMPTS: u32 = 10;
const RETRY_AFTER: Duration = Duration::from_secs(30);

/// Runs in the background; a failure is logged and tried again a few times, then on the next start.
/// The attempts show as one rollout, `start`, in `server.runtime.show`.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(setup: Setup) {
    let recording =
        may_manage(setup.app().config()).is_ok() && runtime_api::begin("start".to_owned());
    let mut attempt = 1;
    let outcome = loop {
        let outcome = bring_up(&setup).await;
        let Err(error) = &outcome else { break outcome };
        warn!(attempt, error = %error.chain(), "cannot bring the services up to date");
        if attempt == ATTEMPTS {
            break outcome;
        }
        if recording {
            runtime_api::note(format!(
                "attempt {attempt} failed, trying again: {}",
                error.chain()
            ));
        }
        attempt += 1;
        sleep(RETRY_AFTER).await;
    };
    if recording {
        runtime_api::finish(&outcome);
    }
}

#[cfg_attr(test, mutants::skip)]
async fn bring_up(setup: &Setup) -> Result<(), SetupError> {
    let config = setup.app().config();
    if may_manage(config).is_ok() {
        reconcile(setup).await?;
    } else {
        wait_healthy(setup.app().http(), config, Bundled::Keycloak).await?;
    }
    peers::identity_bootstrap(setup.app()).await?;
    peers::follow_public_url(setup.app(), &setup.public().base_url).await?;
    Ok(())
}

/// Applies the current config (domain, public URLs, secrets, pinned images, push bouncer) to every bundled service.
/// Replaces only the services whose spec differs, pulling new images first, and waits until each is healthy.
/// Data lives in the database and in named volumes or K3s volume claims, so it survives.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn reconcile(setup: &Setup) -> Result<(), SetupError> {
    let config = setup.app().config();
    may_manage(config)?;
    let env = service_env(setup).await?;
    let zulip = start_all(setup, &env).await?;
    for service in Bundled::ALL {
        wait_healthy(setup.app().http(), config, service).await?;
    }
    if zulip == Applied::Created {
        zulip_started(setup, &env.public.host).await?;
    }
    Ok(())
}

/// Starts or replaces each service as needed; answers what happened to the chat pod.
#[cfg_attr(test, mutants::skip)]
async fn start_all(setup: &Setup, env: &ServiceEnv) -> Result<Applied, SetupError> {
    let config = setup.app().config();
    let keycloak = services::start(config, Bundled::Keycloak, env, Policy::IfChanged).await?;
    let vaultwarden = services::start(config, Bundled::Vaultwarden, env, Policy::IfChanged).await?;
    let zulip = services::start(config, Bundled::Zulip, env, Policy::IfChanged).await?;
    info!(
        ?keycloak,
        ?vaultwarden,
        ?zulip,
        "services match the current settings"
    );
    Ok(zulip)
}

/// Replaces one bundled service even when its settings are unchanged, keeping its data, and waits until it is healthy.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn restart(setup: &Setup, service: Bundled) -> Result<(), SetupError> {
    let config = setup.app().config();
    may_manage(config)?;
    let env = service_env(setup).await?;
    services::start(config, service, &env, Policy::Always).await?;
    wait_healthy(setup.app().http(), config, service).await?;
    if service == Bundled::Zulip {
        zulip_started(setup, &env.public.host).await?;
    }
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
async fn service_env(setup: &Setup) -> Result<ServiceEnv, SetupError> {
    let mut env = setup.service_env()?;
    env.push = peers::chat_push_env(setup.app()).await?;
    Ok(env)
}
