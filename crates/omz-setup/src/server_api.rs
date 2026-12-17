//! `/api/v1/server/*`: the domain, certificates, Google sign-in and service hosts after setup, for admins
//! and for root on the server (`Authorization: Local`). Every change is audited.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use omz_core::actor::ADMIN;
use omz_core::{Actor, Error, Mode, audit};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::{OpenApi, ToSchema};

use crate::api::valid_domain;
use crate::domain::{self, Check, DomainView, Wanted};
use crate::hostnames::{self, HostnameView};
use crate::machine::Setup;
use crate::serverfile::{remove_domain as forget_domain, save_domain};
use crate::{SetupError, peers, tls};

#[derive(OpenApi)]
#[openapi(paths(
    show,
    check,
    set_domain,
    remove_domain,
    set_certificate,
    remove_certificate,
    rotate_pinned,
    set_google,
    remove_google,
    list_hostnames,
    set_hostname,
    remove_hostname
))]
pub(crate) struct ServerApi;

pub(crate) fn router(setup: Setup) -> Router {
    Router::new()
        .route(
            "/api/v1/server/domain",
            get(show).put(set_domain).delete(remove_domain),
        )
        .route("/api/v1/server/domain/check", post(check))
        .route(
            "/api/v1/server/certificate",
            put(set_certificate).delete(remove_certificate),
        )
        .route(
            "/api/v1/server/certificate/pinned/rotate",
            post(rotate_pinned),
        )
        .route(
            "/api/v1/server/sso/google",
            put(set_google).delete(remove_google),
        )
        .route("/api/v1/server/hostnames", get(list_hostnames))
        .route(
            "/api/v1/server/hostnames/{service}",
            put(set_hostname).delete(remove_hostname),
        )
        .with_state(setup)
}

/// Changes need setup complete: during setup, the setup flow sets the domain and Google sign-in.
fn ready(setup: &Setup, actor: &Actor) -> Result<(), Error> {
    actor.require(ADMIN)?;
    if setup.app().mode() == Mode::Ready {
        Ok(())
    } else {
        Err(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "setup_incomplete",
            message: "setup is not complete yet".to_owned(),
            hint: "Finish setup first; its domain and sign-in steps cover this.",
        })
    }
}

async fn record(
    setup: &Setup,
    actor: &Actor,
    action: &str,
    target: &str,
    data: &Value,
) -> Result<(), Error> {
    audit::record(setup.app().db()?.pool(), actor, action, target, data).await?;
    Ok(())
}

type Viewed = Result<(StatusCode, Json<DomainView>), Error>;

/// 202 when a change started, 200 when there was nothing to do.
async fn viewed(setup: &Setup, status: StatusCode) -> Viewed {
    Ok((status, Json(domain::view(setup).await)))
}

/// The domain, its certificate, Google sign-in and the service hosts.
#[utoipa::path(get, path = "/api/v1/server/domain", operation_id = "server.domain.show", tag = "server",
    summary = "Show the server's domain, certificate status, Google sign-in and service hosts",
    description = "Read-only. `status` is `none` without a domain, else the domain certificate's state \
        (`issuing`, `active`, `error`). `certificate` is what browsers get: source, names, issuer, expiry. \
        `apply` follows the background job that moves the bundled services after a change.",
    responses((status = 200, description = "Domain and certificates", body = DomainView)))]
async fn show(State(setup): State<Setup>, actor: Actor) -> Result<Json<DomainView>, Error> {
    actor.require(ADMIN)?;
    Ok(Json(domain::view(&setup).await))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct CheckInput {
    /// The domain to check, e.g. `work.example.com`.
    domain: String,
    /// Also give the advice Meetings needs (UDP 10000); default true.
    meetings: Option<bool>,
}

/// Check a domain before using it.
#[utoipa::path(post, path = "/api/v1/server/domain/check", operation_id = "server.domain.check", tag = "server",
    summary = "Check that a domain points to this server and that port 443 is reachable, with plain-language advice",
    description = "Read-only preflight: resolves the domain's A/AAAA records and compares them with this server's \
        addresses, tries port 443, and checks each service host. `ready` says whether `server.domain.set` will \
        accept it; `advice` lists what to fix, including an sslip.io name for trials without DNS.",
    request_body = CheckInput,
    extensions(("x-omz-read-only" = json!(true))),
    responses((status = 200, description = "Preflight result", body = Check)))]
async fn check(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<CheckInput>,
) -> Result<Json<Check>, Error> {
    actor.require(ADMIN)?;
    let domain = valid_domain(&input.domain)?;
    let wanted = Wanted::meetings(input.meetings, Some(true));
    Ok(Json(domain::preflight(&setup, &domain, &wanted).await))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct DomainInput {
    /// The domain, e.g. `work.example.com`.
    domain: String,
    /// Whether to skip the preflight, e.g. on a private network with an uploaded certificate.
    #[serde(default)]
    skip_checks: bool,
    /// Turn on Meetings at `meet.<domain>` in the same step. Default: on for a new domain, unchanged otherwise.
    meetings: Option<bool>,
}

fn not_ready(check: &Check) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "domain_not_ready",
        message: check.advice.join(" "),
        hint: "Fix what the message says and try again, check with server.domain.check, or pass skip_checks.",
    }
}

/// Set or change the domain.
#[utoipa::path(put, path = "/api/v1/server/domain", operation_id = "server.domain.set", tag = "server",
    summary = "Set or change the server's domain; certificates come from Let's Encrypt without a restart",
    description = "Runs the preflight first (409 `domain_not_ready` with the advice) unless `skip_checks`. \
        Then serves the domain on 443 and asks for its certificates at once; sign-in, passwords and chat \
        move to `https://<domain>` in the background (`apply`). Answers 202 when something changed, 200 \
        when the domain was already set. Connections by address keep the pinned certificate.",
    request_body = DomainInput,
    responses((status = 202, description = "Change started", body = DomainView),
        (status = 200, description = "Already set", body = DomainView)))]
async fn set_domain(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<DomainInput>,
) -> Viewed {
    ready(&setup, &actor)?;
    let domain = valid_domain(&input.domain)?;
    let previous = setup.current_domain();
    let same = previous.as_deref() == Some(domain.as_str());
    let failed = setup.apply().state().status == domain::ApplyStatus::Failed;
    if same && !failed && input.meetings.is_none() {
        return viewed(&setup, StatusCode::OK).await;
    }
    let wanted = Wanted::meetings(input.meetings, (!same).then_some(true));
    if !input.skip_checks {
        let check = domain::preflight(&setup, &domain, &wanted).await;
        if !check.ready {
            return Err(not_ready(&check));
        }
    }
    save_domain(setup.config_path(), &domain)?;
    setup.change_domain(Some(domain.clone())).await;
    let data = json!({"previous": previous, "skip_checks": input.skip_checks, "meetings": wanted.on.contains(&domain::MEET.to_owned())});
    record(&setup, &actor, "server.domain.set", &domain, &data).await?;
    domain::reconfigure(&setup, wanted);
    viewed(&setup, StatusCode::ACCEPTED).await
}

/// Remove the domain.
#[utoipa::path(delete, path = "/api/v1/server/domain", operation_id = "server.domain.remove", tag = "server",
    summary = "Remove the domain: back to the address and the pinned self-signed certificate",
    description = "Idempotent. Stops serving 443, moves the services back to the address in the background \
        and turns off services that need the domain (Meetings). Without a domain it answers 200, or 202 when it \
        runs a failed move of the services again. Refused with 409 `google_needs_domain` while Google sign-in \
        is on: remove it first with server.google.remove.",
    responses((status = 202, description = "Removal started", body = DomainView),
        (status = 200, description = "There was no domain", body = DomainView)))]
async fn remove_domain(State(setup): State<Setup>, actor: Actor) -> Viewed {
    ready(&setup, &actor)?;
    let Some(previous) = setup.current_domain() else {
        return retry_removal(&setup, &actor).await;
    };
    if domain::google(setup.app(), None).await.enabled {
        return Err(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "google_needs_domain",
            message: "Google sign-in is on, and it needs the domain".to_owned(),
            hint: "Turn Google sign-in off first with server.google.remove.",
        });
    }
    forget_domain(setup.config_path())?;
    setup.change_domain(None).await;
    record(
        &setup,
        &actor,
        "server.domain.remove",
        &previous,
        &json!({}),
    )
    .await?;
    domain::reconfigure(&setup, Wanted::all_off());
    viewed(&setup, StatusCode::ACCEPTED).await
}

/// Without a domain, moves the services back to the address again when the last move failed.
async fn retry_removal(setup: &Setup, actor: &Actor) -> Viewed {
    if setup.apply().state().status != domain::ApplyStatus::Failed {
        return viewed(setup, StatusCode::OK).await;
    }
    let data = json!({"retry": true});
    record(setup, actor, "server.domain.remove", "", &data).await?;
    domain::reconfigure(setup, Wanted::all_off());
    viewed(setup, StatusCode::ACCEPTED).await
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct CertificateInput {
    /// The certificate chain in PEM, leaf first.
    cert_pem: String,
    /// Its private key in PEM (PKCS#8, PKCS#1 or SEC1).
    key_pem: String,
}

/// Use your own certificate.
#[utoipa::path(put, path = "/api/v1/server/certificate", operation_id = "server.certificate.set", tag = "server",
    summary = "Use your own certificate for the DNS names it covers, e.g. on a private network",
    description = "Checks that the chain parses, the key matches, it has not expired and names a DNS name \
        (wildcards cover one label). It answers at once, without a restart, for the names it covers, instead \
        of Let's Encrypt. Connections by address keep the pinned certificate, so pinned clients are unaffected.",
    request_body = CertificateInput,
    responses((status = 200, description = "Domain and certificates", body = DomainView)))]
async fn set_certificate(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<CertificateInput>,
) -> Result<Json<DomainView>, Error> {
    ready(&setup, &actor)?;
    let custom = tls::parse_custom(&input.cert_pem, &input.key_pem)?;
    tls::save_custom(
        &setup.app().config().data_dir,
        &input.cert_pem,
        &input.key_pem,
    )?;
    let data = json!({"names": custom.info.names, "issuer": custom.info.issuer, "not_after": custom.info.not_after});
    let target = custom.info.names.join(",");
    setup.tls().resolver().set_custom(Some(custom));
    record(&setup, &actor, "server.certificate.set", &target, &data).await?;
    Ok(Json(domain::view(&setup).await))
}

/// Stop using your own certificate.
#[utoipa::path(delete, path = "/api/v1/server/certificate", operation_id = "server.certificate.remove", tag = "server",
    summary = "Stop using the uploaded certificate; its names go back to Let's Encrypt or the pinned certificate",
    description = "Idempotent; nothing happens when there is none.",
    responses((status = 200, description = "Domain and certificates", body = DomainView)))]
async fn remove_certificate(
    State(setup): State<Setup>,
    actor: Actor,
) -> Result<Json<DomainView>, Error> {
    ready(&setup, &actor)?;
    let had = setup.tls().resolver().custom();
    tls::remove_custom(&setup.app().config().data_dir)?;
    setup.tls().resolver().set_custom(None);
    if let Some(info) = had {
        let data = json!({"names": info.names});
        record(
            &setup,
            &actor,
            "server.certificate.remove",
            &info.names.join(","),
            &data,
        )
        .await?;
    }
    Ok(Json(domain::view(&setup).await))
}

/// Replace the pinned certificate.
#[utoipa::path(post, path = "/api/v1/server/certificate/pinned/rotate", operation_id = "server.certificate.rotate_pinned", tag = "server",
    summary = "Replace the pinned self-signed certificate with a new one; every paired client must pin the new fingerprint",
    description = "The pinned certificate, which connections by address get, keeps its fingerprint across restarts and \
        address changes; only this replaces it. The new one names the server's current addresses and is served from the \
        next connection on, without a restart. `fingerprint` in the answer is the new pin. Desktop apps, phones and CLI \
        profiles that pinned the old one stop connecting until they pair or log in again. 409 \
        `pinned_certificate_configured` when `tls_cert` and `tls_key` in server.toml set the pinned certificate.",
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "Domain and certificates", body = DomainView)))]
async fn rotate_pinned(
    State(setup): State<Setup>,
    actor: Actor,
) -> Result<Json<DomainView>, Error> {
    ready(&setup, &actor)?;
    let old = setup.tls().fingerprint();
    let names = tls::names(setup.hosts());
    tls::rotate_pinned(setup.app().config(), setup.tls(), &names)?;
    let new = setup.tls().fingerprint();
    let data = json!({"old_fingerprint": old, "fingerprint": new, "names": names});
    record(
        &setup,
        &actor,
        "server.certificate.rotate_pinned",
        &new,
        &data,
    )
    .await?;
    Ok(Json(domain::view(&setup).await))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct GoogleInput {
    /// OAuth client ID from Google Cloud, `….apps.googleusercontent.com`.
    client_id: String,
    client_secret: String,
}

/// Turn on Google sign-in.
#[utoipa::path(put, path = "/api/v1/server/sso/google", operation_id = "server.google.set", tag = "server",
    summary = "Turn on Google sign-in, or change its OAuth client; needs a domain",
    description = "Create a web OAuth client in Google Cloud with the authorized redirect URI shown in \
        `google.redirect_uri` of server.domain.show, then pass its ID and secret. 400 `domain_required` \
        without a domain. The secret is never shown again or written to the audit log.",
    request_body = GoogleInput,
    responses((status = 200, description = "Domain and certificates", body = DomainView)))]
async fn set_google(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<GoogleInput>,
) -> Result<Json<DomainView>, Error> {
    ready(&setup, &actor)?;
    if setup.current_domain().is_none() {
        return Err(SetupError::Invalid {
            code: "domain_required",
            message: "Google sign-in needs a domain; set one with server.domain.set".to_owned(),
        }
        .into());
    }
    let client_id = input.client_id.trim().to_owned();
    let client_secret = input.client_secret.trim().to_owned();
    for (field, value, message) in [
        ("client_id", &client_id, "A client ID is required"),
        (
            "client_secret",
            &client_secret,
            "A client secret is required",
        ),
    ] {
        if value.is_empty() {
            return Err(Error::field("invalid_google_client", field, message));
        }
    }
    peers::configure_google(setup.app(), client_id.clone(), client_secret).await?;
    record(&setup, &actor, "server.google.set", &client_id, &json!({})).await?;
    Ok(Json(domain::view(&setup).await))
}

/// Turn off Google sign-in.
#[utoipa::path(delete, path = "/api/v1/server/sso/google", operation_id = "server.google.remove", tag = "server",
    summary = "Turn off Google sign-in; people sign in with passwords or passkeys",
    description = "Idempotent. Accounts created through Google stay; they sign in another way.",
    responses((status = 200, description = "Domain and certificates", body = DomainView)))]
async fn remove_google(
    State(setup): State<Setup>,
    actor: Actor,
) -> Result<Json<DomainView>, Error> {
    ready(&setup, &actor)?;
    if domain::google(setup.app(), None).await.enabled {
        peers::disable_google(setup.app()).await?;
        record(&setup, &actor, "server.google.remove", "google", &json!({})).await?;
    }
    Ok(Json(domain::view(&setup).await))
}

/// List the service hosts.
#[utoipa::path(get, path = "/api/v1/server/hostnames", operation_id = "server.hostnames.list", tag = "server",
    summary = "List services with a host of their own: <prefix>.<domain>, or their dedicated port without a domain",
    responses((status = 200, description = "Service hosts", body = [HostnameView])))]
async fn list_hostnames(
    State(setup): State<Setup>,
    actor: Actor,
) -> Result<Json<Vec<HostnameView>>, Error> {
    actor.require(ADMIN)?;
    Ok(Json(setup.hostname_views()))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct HostnameInput {
    /// One DNS label other than `www` and `api`; the service is served at `<prefix>.<domain>`.
    prefix: String,
    /// Plain-HTTP `host:port` of the service: an address, a DNS name or a K3s Service name.
    upstream: String,
    /// Dedicated port without a domain; default the lowest free one from 7446 to 7499, kept afterwards.
    port: Option<u16>,
}

/// Give a service its own host.
#[utoipa::path(put, path = "/api/v1/server/hostnames/{service}", operation_id = "server.hostnames.set", tag = "server",
    summary = "Give a service its own host: <prefix>.<domain> with its own certificate, or a dedicated port",
    description = "Idempotent. The server reverse-proxies the host (websockets included) to `upstream` with \
        the original Host and X-Forwarded-Proto/Host/For; the service does its own sign-in. With a domain, the \
        name needs a DNS record (one `*.<domain>` record covers every service). 409 `hostname_taken` when \
        another service has the prefix or port.",
    params(("service" = String, Path, description = "The service's id, e.g. `erp`")),
    request_body = HostnameInput,
    responses((status = 200, description = "The service host", body = HostnameView)))]
async fn set_hostname(
    State(setup): State<Setup>,
    actor: Actor,
    Path(service): Path<String>,
    Json(input): Json<HostnameInput>,
) -> Result<Json<HostnameView>, Error> {
    ready(&setup, &actor)?;
    let hostname = hostnames::Hostname {
        service,
        prefix: input.prefix,
        upstream: input.upstream,
        port: input.port,
    };
    let (entry, entries) = hostnames::put(setup.app(), &hostname).await?;
    setup.set_hostnames(entries);
    let data = json!({"prefix": entry.prefix, "upstream": entry.upstream, "port": entry.port});
    record(
        &setup,
        &actor,
        "server.hostnames.set",
        &entry.service,
        &data,
    )
    .await?;
    Ok(Json(setup.hostname_view(&entry)))
}

/// Take a service's host away.
#[utoipa::path(delete, path = "/api/v1/server/hostnames/{service}", operation_id = "server.hostnames.remove", tag = "server",
    summary = "Stop serving a service at its own host and port",
    description = "Idempotent; answers 204 whether or not the service had a host.",
    params(("service" = String, Path, description = "The service's id")),
    responses((status = 204, description = "Removed")))]
async fn remove_hostname(
    State(setup): State<Setup>,
    actor: Actor,
    Path(service): Path<String>,
) -> Result<StatusCode, Error> {
    ready(&setup, &actor)?;
    let (removed, entries) = hostnames::delete(setup.app(), &service).await?;
    setup.set_hostnames(entries);
    if removed {
        record(
            &setup,
            &actor,
            "server.hostnames.remove",
            &service,
            &json!({}),
        )
        .await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request, StatusCode};
    use omz_core::{Actor, Config, Mode, settings};
    use rcgen::{CertificateParams, KeyPair, date_time_ymd};
    use serde_json::{Value, json};
    use tokio::time::{Duration, sleep};
    use tower::ServiceExt;
    use utoipa::OpenApi;
    use uuid::Uuid;

    use super::{ServerApi, router};
    use crate::domain::{ApplyStatus, GOOGLE_SETTING};
    use crate::machine::Setup;
    use crate::testing::{Fixture, fixture, fixture_with_db};
    use crate::tls::fingerprint;

    fn admin() -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: vec!["admin".into()],
        }
    }

    fn member() -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "m@example.com".into(),
            roles: Vec::new(),
        }
    }

    async fn call(
        setup: &Setup,
        method: Method,
        path: &str,
        actor: Actor,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        request.extensions_mut().insert(actor);
        let response = router(setup.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    fn code(body: &Value) -> &str {
        body["error"]["code"].as_str().unwrap_or_default()
    }

    async fn ready() -> Option<Fixture> {
        let (fx, _dsn) = fixture_with_db(&[]).await?;
        fx.setup.app().set_mode(Mode::Ready);
        Some(fx)
    }

    async fn actions(setup: &Setup) -> Vec<(String, String, String)> {
        sqlx::query_as("SELECT action, target, actor_kind FROM omz.audit_log ORDER BY id")
            .fetch_all(setup.app().db().unwrap().pool())
            .await
            .unwrap()
    }

    async fn audit_data(setup: &Setup, action: &str) -> Vec<Value> {
        sqlx::query_scalar("SELECT data FROM omz.audit_log WHERE action = $1 ORDER BY id")
            .bind(action)
            .fetch_all(setup.app().db().unwrap().pool())
            .await
            .unwrap()
    }

    async fn settled(setup: &Setup) -> ApplyStatus {
        for _ in 0..200 {
            let status = setup.apply().state().status;
            if status != ApplyStatus::Running {
                return status;
            }
            sleep(Duration::from_millis(25)).await;
        }
        setup.apply().state().status
    }

    fn pem_pair(names: &[&str], year: i32) -> (String, String) {
        let names: Vec<String> = names.iter().map(|name| (*name).to_owned()).collect();
        let mut params = CertificateParams::new(names).unwrap();
        params.not_before = date_time_ymd(2020, 1, 1);
        params.not_after = date_time_ymd(year, 1, 1);
        let key = KeyPair::generate().unwrap();
        let cert = params.self_signed(&key).unwrap();
        (cert.pem(), key.serialize_pem())
    }

    #[tokio::test]
    async fn only_admins_and_root_may_call_and_changes_wait_for_setup() {
        let fx = fixture(&[]);
        let path = "/api/v1/server/domain";
        let (status, _) = call(&fx.setup, Method::GET, path, Actor::Anonymous, json!(null)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = call(&fx.setup, Method::GET, path, member(), json!(null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(&fx.setup, Method::GET, path, Actor::Setup, json!(null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) =
            call(&fx.setup, Method::GET, path, Actor::LocalRoot, json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["status"], "none");
        assert_eq!(body["domain"], Value::Null);
        assert_eq!(body["certificate"]["source"], "self_signed");
        assert_eq!(body["public_ip"], "203.0.113.7");
        assert_eq!(body["fingerprint"], fx.setup.tls().fingerprint());
        assert_eq!(body["google"]["redirect_uri"], Value::Null);
        assert_eq!(body["apply"]["status"], "idle");
        let input = json!({"domain": "work.example.com", "skip_checks": true});
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), input).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(code(&body), "setup_incomplete");
        let (status, _) = call(&fx.setup, Method::DELETE, path, member(), json!(null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn the_preflight_refuses_a_domain_that_does_not_point_here() {
        let fx = fixture(&[]);
        let check = "/api/v1/server/domain/check";
        let (status, body) = call(
            &fx.setup,
            Method::POST,
            check,
            admin(),
            json!({"domain": "nope"}),
        )
        .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "invalid_domain")
        );
        assert!(body["error"]["fields"]["domain"].is_string());
        let input = json!({"domain": "w2.example.invalid"});
        let (status, body) = call(&fx.setup, Method::POST, check, admin(), input).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ready"], false);
        assert_eq!(body["expected_ips"], json!(["203.0.113.7"]));
        let advice = body["advice"].to_string();
        assert!(advice.contains("203-0-113-7.sslip.io"), "{advice}");
        let Some(fx) = ready().await else {
            return;
        };
        let input = json!({"domain": "w2.example.invalid"});
        let path = "/api/v1/server/domain";
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), input).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "domain_not_ready")
        );
        assert!(
            body["error"]["message"]
                .as_str()
                .unwrap()
                .contains("no DNS record")
        );
        assert_eq!(fx.setup.current_domain(), None);
        assert_eq!(actions(&fx.setup).await, Vec::new());
    }

    #[tokio::test]
    async fn setting_the_domain_saves_it_serves_it_and_is_idempotent() {
        let Some(fx) = ready().await else {
            return;
        };
        let path = "/api/v1/server/domain";
        let (status, body) = call(
            &fx.setup,
            Method::PUT,
            path,
            admin(),
            json!({"domain": "Bad Domain"}),
        )
        .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "invalid_domain")
        );
        let hold = fx.setup.apply().turn.lock().await;
        let input = json!({"domain": "Work.Example.com", "skip_checks": true, "meetings": false});
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), input).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(body["domain"], "work.example.com");
        assert_eq!(body["apply"]["status"], "running");
        assert_eq!(
            body["google"]["redirect_uri"],
            "https://work.example.com/kc/realms/omz/broker/google/endpoint"
        );
        assert_eq!(
            fx.setup.current_domain().as_deref(),
            Some("work.example.com")
        );
        assert_eq!(
            fx.setup.tls().resolver().domain().as_deref(),
            Some("work.example.com")
        );
        let saved = Config::load(&fx.dir.path().join("server.toml")).unwrap();
        assert_eq!(saved.domain.as_deref(), Some("work.example.com"));
        let input = json!({"domain": "work.example.com"});
        let (status, _) = call(&fx.setup, Method::PUT, path, Actor::LocalRoot, input).await;
        assert_eq!(status, StatusCode::OK);
        drop(hold);
        // Without Keycloak, moving the services fails; the same domain again retries it.
        assert_eq!(settled(&fx.setup).await, ApplyStatus::Failed);
        let input = json!({"domain": "work.example.com", "skip_checks": true});
        let (status, _) = call(&fx.setup, Method::PUT, path, Actor::LocalRoot, input).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let audit = actions(&fx.setup).await;
        let kinds: Vec<(&str, &str, &str)> = audit
            .iter()
            .map(|(a, t, k)| (a.as_str(), t.as_str(), k.as_str()))
            .collect();
        assert_eq!(
            kinds,
            [
                ("server.domain.set", "work.example.com", "user"),
                ("server.domain.set", "work.example.com", "local_root")
            ]
        );
    }

    #[tokio::test]
    async fn removing_the_domain_waits_for_google_and_is_idempotent() {
        let Some(fx) = ready().await else {
            return;
        };
        let path = "/api/v1/server/domain";
        let (status, _) = call(&fx.setup, Method::DELETE, path, admin(), json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        let input = json!({"domain": "work.example.com", "skip_checks": true});
        let (status, _) = call(&fx.setup, Method::PUT, path, admin(), input).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let sets = audit_data(&fx.setup, "server.domain.set").await;
        assert_eq!(sets[0]["meetings"], true, "a new domain turns Meetings on");
        let pool = fx.setup.app().db().unwrap().pool().clone();
        settings::set(&pool, GOOGLE_SETTING, &true).await.unwrap();
        let (status, body) = call(&fx.setup, Method::DELETE, path, admin(), json!(null)).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "google_needs_domain")
        );
        settings::set(&pool, GOOGLE_SETTING, &false).await.unwrap();
        let (status, body) = call(&fx.setup, Method::DELETE, path, admin(), json!(null)).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(body["domain"], Value::Null);
        assert_eq!(body["status"], "none");
        assert_eq!(fx.setup.current_domain(), None);
        assert_eq!(fx.setup.tls().resolver().domain(), None);
        let saved = Config::load(&fx.dir.path().join("server.toml")).unwrap();
        assert_eq!(saved.domain, None);
        assert_eq!(settled(&fx.setup).await, ApplyStatus::Failed);
        let (status, _) = call(&fx.setup, Method::DELETE, path, admin(), json!(null)).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(settled(&fx.setup).await, ApplyStatus::Failed);
        let audit: Vec<String> = actions(&fx.setup).await.into_iter().map(|a| a.0).collect();
        assert_eq!(
            audit,
            [
                "server.domain.set",
                "server.domain.remove",
                "server.domain.remove"
            ]
        );
    }

    #[tokio::test]
    async fn an_uploaded_certificate_is_checked_served_and_removable() {
        let Some(fx) = ready().await else {
            return;
        };
        let path = "/api/v1/server/certificate";
        let junk = json!({"cert_pem": "nope", "key_pem": "nope"});
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), junk).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "invalid_certificate")
        );
        let (cert, key) = pem_pair(&["*.corp.example.com"], 2021);
        let old = json!({"cert_pem": cert, "key_pem": key});
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), old).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "certificate_expired")
        );
        let (cert, key) = pem_pair(&["*.corp.example.com", "corp.example.com"], 2090);
        let good = json!({"cert_pem": cert, "key_pem": key});
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), good).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["custom_certificate"]["source"], "custom");
        assert_eq!(
            body["custom_certificate"]["names"],
            json!(["*.corp.example.com", "corp.example.com"])
        );
        assert!(fx.dir.path().join("tls/custom-cert.pem").exists());
        let (status, body) = call(&fx.setup, Method::DELETE, path, admin(), json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["custom_certificate"], Value::Null);
        assert!(!fx.dir.path().join("tls/custom-cert.pem").exists());
        let (status, _) = call(&fx.setup, Method::DELETE, path, admin(), json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        let audit: Vec<(String, String)> = actions(&fx.setup)
            .await
            .into_iter()
            .map(|a| (a.0, a.1))
            .collect();
        let names = "*.corp.example.com,corp.example.com".to_owned();
        assert_eq!(
            audit,
            [
                ("server.certificate.set".to_owned(), names.clone()),
                ("server.certificate.remove".to_owned(), names)
            ]
        );
    }

    #[tokio::test]
    async fn rotating_the_pinned_certificate_is_for_admins_and_changes_the_pin() {
        let Some(fx) = ready().await else {
            return;
        };
        let path = "/api/v1/server/certificate/pinned/rotate";
        let before = fx.setup.tls().fingerprint();
        let (status, body) = call(&fx.setup, Method::POST, path, member(), json!(null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(fx.setup.tls().fingerprint(), before);
        let (status, body) = call(&fx.setup, Method::POST, path, admin(), json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let after = fx.setup.tls().fingerprint();
        assert_ne!(after, before);
        assert_eq!(body["fingerprint"], after);
        assert_eq!(fingerprint(fx.setup.app().config()).unwrap(), after);
        let audit = audit_data(&fx.setup, "server.certificate.rotate_pinned").await;
        assert_eq!(audit.len(), 1);
        assert_eq!(audit[0]["old_fingerprint"], before);
        assert_eq!(audit[0]["fingerprint"], after);
        let names = json!(["127.0.0.1", "203.0.113.7", "localhost"]);
        assert_eq!(audit[0]["names"], names);
        assert_eq!(body["certificate"]["names"], names);
        let targets: Vec<String> = actions(&fx.setup).await.into_iter().map(|a| a.1).collect();
        assert_eq!(targets, [after]);
    }

    #[tokio::test]
    async fn google_needs_a_domain_and_a_client() {
        let Some(fx) = ready().await else {
            return;
        };
        let path = "/api/v1/server/sso/google";
        let input = json!({"client_id": "id.apps.googleusercontent.com", "client_secret": "s"});
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), input).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "domain_required")
        );
        fx.setup
            .change_domain(Some("work.example.com".to_owned()))
            .await;
        let input = json!({"client_id": " ", "client_secret": "s"});
        let (status, body) = call(&fx.setup, Method::PUT, path, admin(), input).await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::BAD_REQUEST, "invalid_google_client")
        );
        assert_eq!(
            body["error"]["fields"],
            json!({"client_id": "A client ID is required"})
        );
        let (status, body) = call(&fx.setup, Method::DELETE, path, admin(), json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["google"]["enabled"], false);
        assert_eq!(actions(&fx.setup).await, Vec::new());
    }

    #[tokio::test]
    async fn service_hosts_are_added_listed_and_removed() {
        let Some(fx) = ready().await else {
            return;
        };
        let input = json!({"prefix": "erp", "upstream": "10.0.0.5:8080"});
        let (status, body) = call(
            &fx.setup,
            Method::PUT,
            "/api/v1/server/hostnames/erp",
            admin(),
            input,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["port"], 7446);
        assert_eq!(body["url"], "https://203.0.113.7:7446");
        assert_eq!(body["host"], Value::Null);
        assert_eq!(fx.setup.hostnames().entries().len(), 1);
        let input = json!({"prefix": "erp", "upstream": "10.0.0.6:80"});
        let (status, body) = call(
            &fx.setup,
            Method::PUT,
            "/api/v1/server/hostnames/crm",
            admin(),
            input,
        )
        .await;
        assert_eq!(
            (status, code(&body)),
            (StatusCode::CONFLICT, "hostname_taken")
        );
        fx.setup
            .change_domain(Some("work.example.com".to_owned()))
            .await;
        let (status, body) = call(
            &fx.setup,
            Method::GET,
            "/api/v1/server/hostnames",
            admin(),
            json!(null),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body[0]["host"], "erp.work.example.com");
        assert_eq!(body[0]["certificate"]["status"], "issuing");
        let names = fx.setup.tls().resolver().acme_names();
        assert_eq!(names, ["erp.work.example.com", "work.example.com"]);
        let (_, view) = call(
            &fx.setup,
            Method::GET,
            "/api/v1/server/domain",
            admin(),
            json!(null),
        )
        .await;
        assert_eq!(view["hostnames"][0]["service"], "erp");
        for _ in 0..2 {
            let (status, _) = call(
                &fx.setup,
                Method::DELETE,
                "/api/v1/server/hostnames/erp",
                admin(),
                json!(null),
            )
            .await;
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
        assert_eq!(fx.setup.hostnames().entries(), Vec::new());
        let audit: Vec<String> = actions(&fx.setup).await.into_iter().map(|a| a.0).collect();
        assert_eq!(audit, ["server.hostnames.set", "server.hostnames.remove"]);
    }

    #[test]
    fn every_operation_has_a_stable_id_and_the_check_is_read_only() {
        let spec = serde_json::to_value(ServerApi::openapi()).unwrap();
        let mut ids: Vec<String> = Vec::new();
        for (_, item) in spec["paths"].as_object().unwrap() {
            for (_, operation) in item.as_object().unwrap() {
                ids.push(operation["operationId"].as_str().unwrap().to_owned());
                assert!(operation["summary"].as_str().is_some_and(|s| !s.is_empty()));
            }
        }
        ids.sort();
        assert_eq!(
            ids,
            [
                "server.certificate.remove",
                "server.certificate.rotate_pinned",
                "server.certificate.set",
                "server.domain.check",
                "server.domain.remove",
                "server.domain.set",
                "server.domain.show",
                "server.google.remove",
                "server.google.set",
                "server.hostnames.list",
                "server.hostnames.remove",
                "server.hostnames.set"
            ]
        );
        let check = &spec["paths"]["/api/v1/server/domain/check"]["post"];
        assert_eq!(check["x-omz-read-only"], true);
    }
}
