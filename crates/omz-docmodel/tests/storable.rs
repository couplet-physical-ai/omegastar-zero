// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Everything the crate returns for storage fits PostgreSQL. Verified on native PostgreSQL 18.6 (UTF8): `text`
//! refuses only U+0000 and `jsonb` only the `\u0000` escape (plus lone surrogates, which a Rust `String` cannot hold).
#[cfg(test)]
#[path = "storable/gen.rs"]
mod generate;
#[cfg(test)]
#[path = "storable/nul.rs"]
mod nul;

use omz_docmodel::{Doc, Refs, outline, refs, to_markdown, to_text, validate};
use serde_json::Value;

/// True when `s` (any string the crate hands back) can be stored as PostgreSQL `text`.
#[cfg(test)]
pub fn storable(s: &str) -> bool {
    !s.contains('\u{0}')
}

/// Serialized JSON PostgreSQL `jsonb` takes, and that reads back as the same value.
#[cfg(test)]
pub fn storable_json(v: &Value) -> Result<(), String> {
    let text = serde_json::to_string(v).map_err(|e| e.to_string())?;
    if !storable(&text) || text.contains("\\u0000") {
        return Err(format!("U+0000 in {text}"));
    }
    let back: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if back != *v {
        return Err(format!("serde_json round trip changed {text}"));
    }
    Ok(())
}

#[cfg(test)]
fn refs_storable(r: &Refs) -> bool {
    let lists = [
        &r.links,
        &r.page_ids,
        &r.mentions,
        &r.blob_ids,
        &r.attachment_ids,
        &r.entities,
    ];
    lists.iter().all(|l| l.iter().all(|s| storable(s)))
}

/// Every derived string of `doc`: JSON (and its round trip through `validate`), text, outline, refs, markdown.
#[cfg(test)]
pub fn doc_storable(doc: &Doc) -> Result<(), String> {
    storable_json(&doc.to_json())?;
    if validate(doc.to_json()).as_ref() != Ok(doc) {
        return Err("validate(to_json) is not the document".into());
    }
    let heads = outline(doc);
    let texts = [to_text(doc), to_markdown(doc)];
    let heads_ok = heads
        .iter()
        .all(|h| storable(&h.text) && h.id.as_deref().is_none_or(storable));
    let ok = texts.iter().all(|t| storable(t)) && heads_ok && refs_storable(&refs(doc));
    if ok {
        Ok(())
    } else {
        Err("U+0000 in text, markdown, outline or refs".into())
    }
}
