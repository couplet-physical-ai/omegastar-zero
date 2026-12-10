//! Brings an install made by an older version up to date when the server starts ready:
//! identity roles for modules added since, and Zulip settings such as the push bouncer.

use tracing::{info, warn};

use crate::driver::zulip_started;
use crate::machine::Setup;
use crate::podman::is_root;
use crate::services::{KEYCLOAK, Recreate, ZULIP, has_env, start_zulip, wait_healthy, zulip_env};
use crate::{SetupError, peers};

/// Runs in the background; a failure is logged and retried on the next start.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(setup: Setup) {
    if let Err(error) = reconcile(&setup).await {
        warn!(error = %error.chain(), "cannot bring the services up to date");
    }
}

#[cfg_attr(test, mutants::skip)]
async fn reconcile(setup: &Setup) -> Result<(), SetupError> {
    wait_healthy(setup.app().http(), KEYCLOAK).await?;
    peers::identity_bootstrap(setup.app()).await?;
    if !is_root() {
        return Ok(());
    }
    let mut env = setup.service_env()?;
    env.push = peers::chat_push_env(setup.app()).await?;
    if has_env(&zulip_env().await, &env.push) {
        return Ok(());
    }
    info!("recreating the chat pod with the push bouncer settings");
    start_zulip(&env, Recreate::Always).await?;
    wait_healthy(setup.app().http(), ZULIP).await?;
    zulip_started(setup, &env.public.host).await
}
