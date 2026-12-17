//! Add-on modules the server offers by id. None is installed until an admin installs it.
//! `services.install` takes a catalog id as its `source`: `omzero modules install procure` needs no image reference.

use serde::Serialize;
use utoipa::ToSchema;

/// One add-on of the catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Addon {
    /// The module id it installs as.
    pub id: &'static str,
    pub name: &'static str,
    pub summary: &'static str,
    /// An image reference with `/omz-module.json` inside.
    pub image: &'static str,
    /// SPDX licence expression.
    pub license: &'static str,
    /// The project the image is built from.
    pub source: &'static str,
    /// The commit of `source` the image is built from.
    pub revision: &'static str,
}

/// Every add-on the server offers.
pub const ADDONS: [Addon; 1] = [Addon {
    id: "procure",
    name: "Procurement",
    summary: "Purchase requests, approvals, purchase orders, vendors and invoices",
    image: "ghcr.io/couplet-physical-ai/omz-procure:0.2.4",
    license: "Apache-2.0",
    source: "openprocure",
    revision: "3fe9787b3fc8e968ea3e69430a6c44b44b26d29d",
}];

/// An add-on as `services.catalog` lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct CatalogEntry {
    /// The module id; install it with this as `source`.
    pub id: String,
    pub name: String,
    pub summary: String,
    pub image: String,
    pub license: String,
    /// The project the image is built from.
    pub source: String,
    /// The commit of `source` the image is built from.
    pub revision: String,
    pub installed: bool,
}

/// The add-ons, each marked installed when `installed` holds its id.
pub(crate) fn entries(installed: &[String]) -> Vec<CatalogEntry> {
    ADDONS
        .iter()
        .map(|addon| CatalogEntry {
            id: addon.id.to_owned(),
            name: addon.name.to_owned(),
            summary: addon.summary.to_owned(),
            image: addon.image.to_owned(),
            license: addon.license.to_owned(),
            source: addon.source.to_owned(),
            revision: addon.revision.to_owned(),
            installed: installed.iter().any(|id| id == addon.id),
        })
        .collect()
}

/// The image of the add-on `source` names, else `source` itself.
pub(crate) fn image(source: &str) -> &str {
    ADDONS
        .iter()
        .find(|addon| addon.id == source)
        .map_or(source, |addon| addon.image)
}

/// The image an add-on pinned at `installed` moves to.
/// That is the catalog's pin when `installed` is an older tag of the same image, else `None`.
pub(crate) fn newer_pin(installed: &str) -> Option<&'static str> {
    let repository = |image: &str| {
        image
            .rsplit_once(':')
            .map_or(image, |(name, _tag)| name)
            .to_owned()
    };
    ADDONS
        .iter()
        .find(|addon| repository(addon.image) == repository(installed) && addon.image != installed)
        .map(|addon| addon.image)
}

#[cfg(test)]
mod tests {
    use super::{entries, image, newer_pin};

    #[test]
    fn a_catalog_id_names_its_image_and_anything_else_stays() {
        assert_eq!(
            image("procure"),
            "ghcr.io/couplet-physical-ai/omz-procure:0.2.4"
        );
        assert_eq!(image("registry.test/procure:1"), "registry.test/procure:1");
        assert_eq!(image("procurement"), "procurement");
    }

    #[test]
    fn an_older_tag_of_an_add_on_moves_to_the_pin() {
        assert_eq!(
            newer_pin("ghcr.io/couplet-physical-ai/omz-procure:0.2.0"),
            Some(super::ADDONS[0].image)
        );
        assert_eq!(newer_pin(super::ADDONS[0].image), None);
        assert_eq!(newer_pin("registry.test/omz-procure:0.2.0"), None);
        assert_eq!(
            newer_pin("ghcr.io/couplet-physical-ai/omz-procure"),
            Some(super::ADDONS[0].image)
        );
    }

    #[test]
    fn entries_say_which_add_ons_are_installed() {
        let marks = |installed: &[&str]| -> Vec<(String, bool)> {
            let installed: Vec<String> = installed.iter().map(|s| (*s).to_owned()).collect();
            entries(&installed)
                .into_iter()
                .map(|entry| (entry.id, entry.installed))
                .collect()
        };
        assert_eq!(marks(&[]), [("procure".to_owned(), false)]);
        assert_eq!(marks(&["hello", "procure"]), [("procure".to_owned(), true)]);
        assert_eq!(marks(&["procurement"]), [("procure".to_owned(), false)]);
    }
}
