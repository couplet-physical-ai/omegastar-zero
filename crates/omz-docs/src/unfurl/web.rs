//! Page to web preview: no card for login walls or unusable titles; the image re-checked and sized;
//! favicons never SVG or `data:`; same-site canonical only; image URLs not yet signed.
//! Every probe goes through the same SSRF policy as the page.

use std::time::Duration;

use chrono::{DateTime, Utc};
use omz_docmodel::sniff::{self, ImageKind};
use tokio::time::Instant;
use url::Url;

use super::fetch::{self, Fetched, MAX_IMAGE_BYTES, Policy, Want};
use super::html::{self, Head, Icon};
use super::policy::{self, SafeUrl};
use super::walls;

/// The page budget: DNS, connect, TLS, reads, redirects and the probes.
pub const PAGE_TIMEOUT: Duration = Duration::from_secs(5);
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MIN_PROBE_LEFT: Duration = Duration::from_millis(750);
const MAX_SIDE: u32 = 20_000;

/// A public page's preview: public web data, cached across callers and signed per response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebPreview {
    pub canonical_url: String,
    pub kind: String,
    pub title: String,
    pub domain: String,
    pub summary: Option<String>,
    pub site_name: Option<String>,
    /// Checked absolute URL, not signed yet
    pub image: Option<String>,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
    /// Checked absolute URL, not signed yet
    pub favicon: Option<String>,
    pub fetched_at: DateTime<Utc>,
}

/// One deadline over the page and its probes, and the cap of each probe.
#[derive(Clone, Copy, Debug)]
pub struct Budget {
    pub deadline: Instant,
    pub probe: Duration,
}

impl Budget {
    /// The routes' budget: 5 s for the page, at most 2 s per probe.
    pub fn page() -> Self {
        Self {
            deadline: Instant::now() + PAGE_TIMEOUT,
            probe: PROBE_TIMEOUT,
        }
    }

    // A probe's own deadline, or `None` when too little of the page budget is left to try one.
    fn probe_until(self) -> Option<Instant> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        (left >= MIN_PROBE_LEFT).then(|| Instant::now() + left.min(self.probe))
    }
}

/// Fetches `raw` under `policy` and builds its preview; `None` means a plain link.
pub async fn preview(
    policy: Policy,
    raw: &str,
    blocked: &[&str],
    budget: Budget,
) -> Option<WebPreview> {
    match fetch::page(policy, raw, blocked, budget.deadline).await {
        Ok(page) => build(policy, &page, blocked, budget).await,
        Err(error) => {
            tracing::debug!(?error, "docs: unfurl refused");
            None
        }
    }
}

async fn build(
    policy: Policy,
    page: &Fetched,
    blocked: &[&str],
    budget: Budget,
) -> Option<WebPreview> {
    if walls::login_wall(&page.url) {
        return None;
    }
    let head = html::head(&page.body);
    let title = head.title.clone().filter(|t| !walls::unusable_title(t))?;
    let base = &page.url.url;
    let domain = page.url.domain().to_owned();
    let (image, image_width, image_height) = image(policy, &head, base, blocked, budget).await;
    let favicon = favicon(policy, &head, &page.url, blocked, budget).await;
    Some(WebPreview {
        canonical_url: canonical(&head, &page.url, blocked),
        kind: kind(head.og_type.as_deref()),
        summary: head.description.filter(|s| !s.eq_ignore_ascii_case(&title)),
        site_name: head.site_name.filter(|s| !names_domain(s, &domain)),
        title,
        domain,
        image,
        image_width,
        image_height,
        favicon,
        fetched_at: Utc::now(),
    })
}

fn names_domain(site: &str, domain: &str) -> bool {
    let s = site.to_lowercase();
    s == domain || s.strip_prefix("www.") == Some(domain)
}

fn canonical(head: &Head, page: &SafeUrl, blocked: &[&str]) -> String {
    head.canonical
        .as_deref()
        .and_then(|link| policy::resolve(link, &page.url, blocked))
        .filter(|c| same_site(c.domain(), page.domain()))
        .map_or_else(|| page.key.clone(), |c| c.key)
}

fn same_site(a: &str, b: &str) -> bool {
    a == b || a.ends_with(&format!(".{b}")) || b.ends_with(&format!(".{a}"))
}

/// The card kind from `og:type`.
pub fn kind(og_type: Option<&str>) -> String {
    match og_type.map(str::to_ascii_lowercase).as_deref() {
        Some(t) if t.starts_with("video") => "video",
        Some("article" | "blog" | "news") => "article",
        Some("profile") => "profile",
        _ => "website",
    }
    .to_owned()
}

type Sized = (Option<String>, Option<u32>, Option<u32>);

async fn image(policy: Policy, head: &Head, base: &Url, blocked: &[&str], budget: Budget) -> Sized {
    let Some(img) = head
        .image
        .as_deref()
        .and_then(|d| policy::resolve(d, base, blocked))
        .filter(|u| !u.url.path().to_ascii_lowercase().ends_with(".svg"))
    else {
        return (None, None, None);
    };
    let declared =
        dimension(head.image_width.as_deref()).zip(dimension(head.image_height.as_deref()));
    if let Some((w, h)) = declared {
        return (Some(img.key), Some(w), Some(h));
    }
    match probe(policy, &img.key, blocked, budget).await {
        Probe::Size(w, h) => (Some(img.key), Some(w), Some(h)),
        Probe::Unknown => (Some(img.key), None, None),
        Probe::Drop => (None, None, None),
    }
}

fn dimension(v: Option<&str>) -> Option<u32> {
    let t = v?.trim().to_ascii_lowercase();
    let t = t.strip_suffix("px").unwrap_or(&t);
    let digits = !t.is_empty() && t.bytes().all(|c| c.is_ascii_digit());
    digits
        .then(|| t.parse::<u32>().ok())
        .flatten()
        .filter(|n| (1..=MAX_SIDE).contains(n))
}

#[derive(Debug, PartialEq, Eq)]
enum Probe {
    Size(u32, u32),
    Unknown,
    Drop,
}

// Reads the image's first bytes for its size: a refusal or a non-image drops it, a slow host keeps it unsized.
async fn probe(policy: Policy, url: &str, blocked: &[&str], budget: Budget) -> Probe {
    let Some(until) = budget.probe_until() else {
        return Probe::Unknown;
    };
    match fetch::fetch(policy, url, blocked, Want::PROBE, until).await {
        Ok(f) => sized(&f),
        Err(error) if error.is_timeout() => Probe::Unknown,
        Err(_) => Probe::Drop,
    }
}

fn sized(f: &Fetched) -> Probe {
    let kind = sniff::image_kind(&f.body);
    let too_big = f
        .content_length
        .is_some_and(|n| usize::try_from(n).map_or(true, |n| n > MAX_IMAGE_BYTES));
    if kind == ImageKind::None || too_big {
        return Probe::Drop;
    }
    sniff::dimensions(&f.body, kind).map_or(Probe::Unknown, |(w, h)| Probe::Size(w, h))
}

// The best declared raster icon, else `/favicon.ico` when it really is an image (it 404s often), else none.
async fn favicon(
    policy: Policy,
    head: &Head,
    page: &SafeUrl,
    blocked: &[&str],
    budget: Budget,
) -> Option<String> {
    let scored = head.icons.iter().rev().filter_map(|i| {
        Some((
            icon_score(i)?,
            policy::resolve(&i.href, &page.url, blocked)?,
        ))
    });
    if let Some((_, best)) = scored.max_by_key(|(s, _)| *s) {
        return Some(best.key);
    }
    let fallback = policy::resolve("/favicon.ico", &page.url, blocked)?;
    let until = budget.probe_until()?;
    fetch::fetch(policy, &fallback.key, blocked, Want::PROBE, until)
        .await
        .is_ok_and(|f| matches!(sized(&f), Probe::Size(..) | Probe::Unknown))
        .then_some(fallback.key)
}

/// Higher is better; `None` is unusable (SVG or `data:`). Apple touch icons, then 32-192 px, then PNG.
fn icon_score(i: &Icon) -> Option<u32> {
    let href = i.href.to_ascii_lowercase();
    let path = href.split(['?', '#']).next().unwrap_or_default();
    if i.kind.contains("svg") || extension(path, "svg") || href.starts_with("data:") {
        return None;
    }
    let biggest = i
        .sizes
        .split_whitespace()
        .filter_map(side)
        .max()
        .unwrap_or(0);
    if i.rel.iter().any(|r| r.starts_with("apple-touch-icon")) {
        return Some(300 + if biggest == 0 { 180 } else { biggest.min(180) });
    }
    Some(sized_score(
        biggest,
        if i.kind.contains("png") || extension(path, "png") {
            Kind::Png
        } else {
            Kind::Other
        },
    ))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Png,
    Other,
}

// `path` (already lower-cased) ends in `.ext`.
fn extension(path: &str, ext: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, e)| e == ext)
}

fn sized_score(biggest: u32, kind: Kind) -> u32 {
    match biggest {
        32..=192 => 200 + biggest,
        0 if kind == Kind::Png => 150,
        0 => 50,
        _ => 100 + biggest.min(31),
    }
}

fn side(size: &str) -> Option<u32> {
    let (w, h) = size.split_once('x')?;
    Some(w.parse::<u32>().ok()?.min(h.parse::<u32>().ok()?))
}

#[cfg(test)]
mod tests {
    use super::{Icon, dimension, icon_score, kind, names_domain, same_site, side};

    fn icon(rel: &str, href: &str, sizes: &str, kind: &str) -> Icon {
        Icon {
            rel: rel.split_whitespace().map(str::to_owned).collect(),
            href: href.to_owned(),
            sizes: sizes.to_owned(),
            kind: kind.to_owned(),
        }
    }

    #[test]
    fn icons_rank_touch_then_sized_then_png_and_never_svg() {
        let touch = icon_score(&icon("apple-touch-icon", "/t.png", "", "")).unwrap();
        let sized = icon_score(&icon("icon", "/f.png", "64x64", "")).unwrap();
        let png = icon_score(&icon("icon", "/f.png", "", "")).unwrap();
        let ico = icon_score(&icon("icon", "/f.ico", "", "")).unwrap();
        let huge = icon_score(&icon("icon", "/f.ico", "512x512", "")).unwrap();
        assert!(touch > sized && sized > png && png > huge && huge > ico);
        assert_eq!(icon_score(&icon("icon", "/f.svg?v=1", "", "")), None);
        assert_eq!(icon_score(&icon("icon", "/f", "", "image/svg+xml")), None);
        assert_eq!(
            icon_score(&icon("icon", "data:image/png;base64,AA", "", "")),
            None
        );
        assert_eq!(side("16x32"), Some(16));
        assert_eq!(side("any"), None);
    }

    #[test]
    fn sizes_kinds_and_sites_are_checked() {
        assert_eq!(dimension(Some(" 1200px ")), Some(1200));
        assert_eq!(dimension(Some("0")), None);
        assert_eq!(dimension(Some("20001")), None);
        assert_eq!(dimension(Some("12.5")), None);
        assert_eq!(dimension(None), None);
        assert_eq!(kind(Some("Video.Movie")), "video");
        assert_eq!(kind(Some("blog")), "article");
        assert_eq!(kind(Some("profile")), "profile");
        assert_eq!(kind(None), "website");
        assert!(same_site("docs.example.com", "example.com"));
        assert!(!same_site("badexample.com", "example.com"));
        assert!(names_domain("WWW.example.com", "example.com"));
        assert!(!names_domain("Example", "example.com"));
    }
}
