//! Brings the bundled services in line with the current config and release when the server starts ready,
//! and whenever the config changes: identity roles for modules added since, pinned images, the domain,
//! public URLs, secrets and the push bouncer.

use tracing::{info, warn};

use crate::driver::zulip_started;
use crate::machine::Setup;
use crate::podman::is_root;
use crate::services::{
    KEYCLOAK, Recreate, ServiceEnv, Started, VAULTWARDEN, ZULIP, start_keycloak, start_vaultwarden,
    start_zulip, wait_healthy,
};
use crate::{SetupError, peers};

/// Runs in the background; a failure is logged and retried on the next start.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(setup: Setup) {
    let done = async {
        if is_root() {
            reconcile(&setup).await?;
        } else {
            wait_healthy(setup.app().http(), KEYCLOAK).await?;
        }
        peers::identity_bootstrap(setup.app()).await?;
        Ok::<(), SetupError>(())
    };
    if let Err(error) = done.await {
        warn!(error = %error.chain(), "cannot bring the services up to date");
    }
}

/// Applies the current config (domain, public URLs, secrets, pinned images, push bouncer) to every bundled service.
/// Recreates only the services whose container differs, pulling new images first, and waits until each is healthy.
/// Data lives in the database and named volumes, so it survives.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn reconcile(setup: &Setup) -> Result<(), SetupError> {
    if !is_root() {
        return Err(SetupError::NotRoot);
    }
    let env = service_env(setup).await?;
    let zulip = start_all(&env).await?;
    for service in [KEYCLOAK, VAULTWARDEN, ZULIP] {
        wait_healthy(setup.app().http(), service).await?;
    }
    if zulip == Started::Created {
        zulip_started(setup, &env.public.host).await?;
    }
    Ok(())
}

/// Starts or recreates each service as needed; answers what happened to the chat pod.
#[cfg_attr(test, mutants::skip)]
async fn start_all(env: &ServiceEnv) -> Result<Started, SetupError> {
    let keycloak = start_keycloak(env, Recreate::IfChanged).await?;
    let vaultwarden = start_vaultwarden(env, Recreate::IfChanged).await?;
    let zulip = start_zulip(env, Recreate::IfChanged).await?;
    info!(
        ?keycloak,
        ?vaultwarden,
        ?zulip,
        "services match the current settings"
    );
    Ok(zulip)
}

#[cfg_attr(test, mutants::skip)]
async fn service_env(setup: &Setup) -> Result<ServiceEnv, SetupError> {
    let mut env = setup.service_env()?;
    env.push = peers::chat_push_env(setup.app()).await?;
    Ok(env)
}
