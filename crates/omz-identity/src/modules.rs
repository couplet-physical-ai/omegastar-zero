//! Permissions of modules added while the server runs, such as service modules: their Keycloak roles,
//! the defaults they add to the built-in roles, and their place in the permission catalog.

use std::collections::{BTreeMap, HashMap};
use std::slice;
use std::sync::{LazyLock, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};

use axum::http::Method;
use omz_core::{AppState, Result};
use serde_json::{Value, json};

use crate::access::differences;
use crate::auth::{LEVELS, forget_users};
use crate::bootstrap::{Extra, ignore_conflict, set_composites};
use crate::kc::Keycloak;

/// Built-in roles a module may add default permissions to.
pub const DEFAULT_ROLES: [&str; 2] = ["member", "guest"];

static ADDED: LazyLock<RwLock<BTreeMap<String, ModuleAccess>>> = LazyLock::new(RwLock::default);

/// A module's permissions: `<id>:read`, `<id>:write` and `<id>:admin`, then its own ones.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModuleAccess {
    pub id: String,
    /// `<id>:<name>` permissions beyond the three levels, with what each allows.
    pub permissions: BTreeMap<String, String>,
    /// `member` or `guest` to the module permissions that role gains.
    pub defaults: BTreeMap<String, Vec<String>>,
}

impl ModuleAccess {
    /// Every permission of the module with its description, levels first.
    pub fn roles(&self) -> Vec<(String, String)> {
        LEVELS
            .iter()
            .map(|level| {
                (
                    format!("{}:{level}", self.id),
                    format!("omz {}:{level}", self.id),
                )
            })
            .chain(self.permissions.iter().map(|(k, v)| (k.clone(), v.clone())))
            .collect()
    }
}

fn added() -> RwLockReadGuard<'static, BTreeMap<String, ModuleAccess>> {
    ADDED.read().unwrap_or_else(PoisonError::into_inner)
}

fn added_mut() -> RwLockWriteGuard<'static, BTreeMap<String, ModuleAccess>> {
    ADDED.write().unwrap_or_else(PoisonError::into_inner)
}

/// Puts the module's permissions in this server's catalog without asking Keycloak, as at start-up.
pub fn announce(access: &ModuleAccess) {
    added_mut().insert(access.id.clone(), access.clone());
}

/// Takes the module's permissions out of the catalog.
pub fn withdraw(id: &str) {
    added_mut().remove(id);
}

/// Permissions of the announced modules.
pub(crate) fn added_catalog() -> Vec<String> {
    added()
        .values()
        .flat_map(|access| access.roles().into_iter().map(|(name, _)| name))
        .collect()
}

/// The description an announced module gave `permission`.
pub(crate) fn description(permission: &str) -> Option<String> {
    let (id, _) = permission.split_once(':')?;
    added().get(id)?.permissions.get(permission).cloned()
}

/// Whether a module is built into the server or added while it runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Origin {
    BuiltIn,
    Added,
}

fn origin(state: &AppState, id: &str) -> Origin {
    if state.module(id).is_some() {
        Origin::BuiltIn
    } else {
        Origin::Added
    }
}

/// Creates the module's roles in Keycloak and deletes the ones it does not declare.
/// The module admin role holds `write`, `read` and the module's own permissions,
/// and the built-in `admin` holds the module admin role.
/// The `member` and `guest` defaults follow the manifest; a built-in module keeps its own.
/// Then the module joins the catalog. Running it again changes nothing.
#[cfg_attr(test, mutants::skip)]
pub async fn register_module(state: &AppState, access: &ModuleAccess) -> Result<()> {
    let origin = origin(state, &access.id);
    let kc = Keycloak::new(state).await?;
    let wanted = access.roles();
    for (name, description) in &wanted {
        let body = json!({"name": name, "description": description});
        let create = kc.request(Method::POST, kc.url(&["roles"])?).json(&body);
        ignore_conflict(kc.send(create, "role").await)?;
    }
    let own = format!("{}:", access.id);
    let names: Vec<String> = wanted.iter().map(|(name, _)| name.clone()).collect();
    delete_roles(
        &kc,
        &stale_roles(&role_names(&kc).await?, &own, &names, origin),
    )
    .await?;
    let reps = brief_roles(&kc).await?;
    let by_name: HashMap<&str, Value> = reps
        .iter()
        .filter_map(|rep| {
            let name = rep.get("name")?.as_str()?;
            Some((name, json!({"id": rep.get("id"), "name": name})))
        })
        .collect();
    let [read, write, admin] = LEVELS.map(|level| format!("{}:{level}", access.id));
    set_composites(&kc, &write, slice::from_ref(&read), &by_name, Extra::Keep).await?;
    let mut held = vec![read, write];
    held.extend(access.permissions.keys().cloned());
    set_composites(&kc, &admin, &held, &by_name, Extra::Keep).await?;
    set_composites(&kc, "admin", &[admin], &by_name, Extra::Keep).await?;
    if origin == Origin::Added {
        for role in DEFAULT_ROLES {
            let wanted = access.defaults.get(role).cloned().unwrap_or_default();
            sync_own(&kc, role, &own, &wanted, &by_name).await?;
        }
    }
    announce(access);
    forget_users();
    Ok(())
}

/// Deletes the module's `<id>:*` roles and takes the module out of the catalog.
/// A built-in module keeps its three levels.
#[cfg_attr(test, mutants::skip)]
pub async fn unregister_module(state: &AppState, id: &str) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    let own = format!("{id}:");
    let doomed = stale_roles(&role_names(&kc).await?, &own, &[], origin(state, id));
    delete_roles(&kc, &doomed).await?;
    withdraw(id);
    forget_users();
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
async fn delete_roles(kc: &Keycloak, names: &[String]) -> Result<()> {
    for name in names {
        let url = kc.url(&["roles", name])?;
        kc.send(kc.request(Method::DELETE, url), "role").await?;
    }
    Ok(())
}

/// Roles named `own…` that `keep` leaves out; for a built-in module the three levels always stay.
fn stale_roles(existing: &[String], own: &str, keep: &[String], origin: Origin) -> Vec<String> {
    let level = |name: &str| {
        name.strip_prefix(own)
            .is_some_and(|rest| LEVELS.contains(&rest))
    };
    existing
        .iter()
        .filter(|n| {
            n.starts_with(own) && !keep.contains(n) && !(origin == Origin::BuiltIn && level(n))
        })
        .cloned()
        .collect()
}

#[cfg_attr(test, mutants::skip)]
async fn brief_roles(kc: &Keycloak) -> Result<Vec<Value>> {
    let mut url = kc.url(&["roles"])?;
    url.query_pairs_mut()
        .append_pair("briefRepresentation", "true")
        .append_pair("max", "10000");
    kc.get_json(url, "role").await
}

#[cfg_attr(test, mutants::skip)]
async fn role_names(kc: &Keycloak) -> Result<Vec<String>> {
    Ok(brief_roles(kc)
        .await?
        .iter()
        .filter_map(|rep| rep.get("name")?.as_str().map(str::to_owned))
        .collect())
}

/// Makes the `own`-prefixed composites of `role` exactly `wanted`, leaving its other composites alone.
#[cfg_attr(test, mutants::skip)]
async fn sync_own(
    kc: &Keycloak,
    role: &str,
    own: &str,
    wanted: &[String],
    by_name: &HashMap<&str, Value>,
) -> Result<()> {
    let url = kc.url(&["roles", role, "composites"])?;
    let current: Vec<Value> = kc.get_json(url.clone(), "role").await?;
    let names: Vec<String> = current
        .iter()
        .filter_map(|rep| rep.get("name")?.as_str().map(str::to_owned))
        .filter(|name| name.starts_with(own))
        .collect();
    let (add, remove) = differences(&names, wanted);
    let add: Vec<&Value> = add.iter().filter_map(|n| by_name.get(n.as_str())).collect();
    if !add.is_empty() {
        kc.send(kc.request(Method::POST, url.clone()).json(&add), "role")
            .await?;
    }
    let remove: Vec<&Value> = current
        .iter()
        .filter(|rep| {
            rep.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| remove.iter().any(|r| r == n))
        })
        .collect();
    if !remove.is_empty() {
        kc.send(kc.request(Method::DELETE, url).json(&remove), "role")
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::{
        ModuleAccess, Origin, added_catalog, announce, description, stale_roles, withdraw,
    };

    #[test]
    fn announced_modules_join_the_catalog_until_withdrawn() {
        let access = ModuleAccess {
            id: "zz_catalog_test".into(),
            permissions: BTreeMap::from([("zz_catalog_test:approve".into(), "Approve".into())]),
            defaults: BTreeMap::new(),
        };
        assert_eq!(
            access.roles(),
            [
                (
                    "zz_catalog_test:read".to_owned(),
                    "omz zz_catalog_test:read".to_owned()
                ),
                (
                    "zz_catalog_test:write".to_owned(),
                    "omz zz_catalog_test:write".to_owned()
                ),
                (
                    "zz_catalog_test:admin".to_owned(),
                    "omz zz_catalog_test:admin".to_owned()
                ),
                ("zz_catalog_test:approve".to_owned(), "Approve".to_owned()),
            ]
        );
        announce(&access);
        assert!(added_catalog().contains(&"zz_catalog_test:approve".to_owned()));
        assert_eq!(
            description("zz_catalog_test:approve").as_deref(),
            Some("Approve")
        );
        assert_eq!(description("zz_catalog_test:read"), None);
        assert_eq!(description("nothing"), None);
        withdraw("zz_catalog_test");
        assert!(
            !added_catalog()
                .iter()
                .any(|p| p.starts_with("zz_catalog_test:"))
        );
    }

    #[test]
    fn stale_roles_are_the_module_s_undeclared_ones() {
        let strings =
            |items: &[&str]| -> Vec<String> { items.iter().map(|s| (*s).to_owned()).collect() };
        let existing = strings(&[
            "hello:read",
            "hello:old",
            "hello:greet",
            "hellox:read",
            "admin",
            "hello:admin",
        ]);
        let keep = strings(&["hello:greet"]);
        assert_eq!(
            stale_roles(&existing, "hello:", &keep, Origin::Added),
            strings(&["hello:read", "hello:old", "hello:admin"])
        );
        assert_eq!(
            stale_roles(&existing, "hello:", &keep, Origin::BuiltIn),
            strings(&["hello:old"])
        );
        assert_eq!(
            stale_roles(&existing, "hello:", &[], Origin::Added),
            strings(&["hello:read", "hello:old", "hello:greet", "hello:admin"])
        );
    }
}
