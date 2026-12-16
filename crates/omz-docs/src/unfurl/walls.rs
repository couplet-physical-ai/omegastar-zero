// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Pages not worth a card: identity-provider hosts and sign-in paths (login walls), and challenge, error and
//! sign-in titles.

use super::policy::SafeUrl;

const LOGIN_HOSTS: [&str; 13] = [
    "accounts.google.com",
    "login.microsoftonline.com",
    "login.microsoft.com",
    "login.live.com",
    "login.windows.net",
    "signin.aws.amazon.com",
    "id.atlassian.com",
    "auth.atlassian.com",
    "login.salesforce.com",
    "appleid.apple.com",
    "idmsa.apple.com",
    "login.yahoo.com",
    "sso.godaddy.com",
];
const LOGIN_HOST_SUFFIXES: [&str; 11] = [
    ".okta.com",
    ".oktapreview.com",
    ".okta-emea.com",
    ".auth0.com",
    ".onelogin.com",
    ".pingone.com",
    ".pingidentity.com",
    ".duosecurity.com",
    ".cloudflareaccess.com",
    ".b2clogin.com",
    ".jumpcloud.com",
];
const LOGIN_HOST_PREFIXES: [&str; 6] = ["login.", "signin.", "sso.", "auth.", "idp.", "accounts."];
const LOGIN_PATHS: [&str; 27] = [
    "login",
    "log-in",
    "log_in",
    "signin",
    "sign-in",
    "sign_in",
    "signon",
    "sso",
    "saml",
    "saml2",
    "oauth",
    "oauth2",
    "openid",
    "sessions/new",
    "auth/login",
    "auth/signin",
    "users/sign_in",
    "user/login",
    "account/login",
    "accounts/login",
    "accounts/signin",
    "servicelogin",
    "i/flow/login",
    "signup/login",
    "authorize",
    "oauth/authorize",
    "login/oauth/authorize",
];
const LOGIN_WORDS: [&str; 16] = [
    "sign in",
    "sign-in",
    "signin",
    "sign on",
    "sign-on",
    "single sign-on",
    "log in",
    "log-in",
    "login",
    "log on",
    "sign in to continue",
    "sign in to your account",
    "log in to your account",
    "login required",
    "authentication required",
    "authorization required",
];
const BLOCKED_TITLES: [&str; 24] = [
    "access denied",
    "forbidden",
    "unauthorized",
    "unauthorised",
    "just a moment",
    "please verify you are a human",
    "are you a robot",
    "security check",
    "security checkpoint",
    "captcha",
    "robot check",
    "verifying you are human",
    "one more step",
    "request blocked",
    "blocked",
    "page not found",
    "not found",
    "error",
    "server error",
    "site not found",
    "this site can't be reached",
    "this site can’t be reached",
    "bad request",
    "service unavailable",
];
const BLOCKED_TITLE_PREFIXES: [&str; 3] = [
    "just a moment",
    "attention required",
    "verifying you are human",
];
const ERROR_CODES: [&str; 11] = [
    "400", "401", "403", "404", "410", "429", "451", "500", "502", "503", "504",
];
const SEPARATORS: [&str; 9] = [" - ", " – ", " — ", ": ", "|", "·", "•", "–", "—"];

/// The final URL is an identity provider or a sign-in path: a login wall, not the page that was linked.
pub fn login_wall(u: &SafeUrl) -> bool {
    let host = u.host.as_str();
    if LOGIN_HOSTS.contains(&host) || LOGIN_HOST_SUFFIXES.iter().any(|s| host.ends_with(s)) {
        return true;
    }
    let path = u.url.path().to_ascii_lowercase();
    let idp_host = LOGIN_HOST_PREFIXES.iter().any(|p| host.starts_with(p));
    (idp_host && path == "/") || login_path(&path)
}

// `/login`, `/en-us/signin/…`, `/oauth2?…`: an optional locale segment, then a sign-in token ending the segment.
fn login_path(path: &str) -> bool {
    let rest = path.strip_prefix('/').unwrap_or(path);
    let after_locale = rest
        .split_once('/')
        .filter(|(first, _)| is_locale(first))
        .map(|(_, r)| r);
    [Some(rest), after_locale]
        .into_iter()
        .flatten()
        .any(starts_with_token)
}

fn is_locale(s: &str) -> bool {
    let b = s.as_bytes();
    let letters =
        |r: Option<&[u8]>| r.is_some_and(|r| r.len() == 2 && r.iter().all(u8::is_ascii_lowercase));
    match b.len() {
        2 => letters(Some(b)),
        5 => letters(b.get(..2)) && matches!(b.get(2), Some(b'-' | b'_')) && letters(b.get(3..)),
        _ => false,
    }
}

fn starts_with_token(rest: &str) -> bool {
    LOGIN_PATHS.iter().any(|t| {
        rest.strip_prefix(t)
            .is_some_and(|after| after.is_empty() || after.starts_with(['/', '.', '?']))
    })
}

/// Sign-in, challenge and error pages: their title is not worth a card.
pub fn unusable_title(title: &str) -> bool {
    let text = title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let bare = text.trim_matches([' ', '.', '!', '?', '…']);
    if bare.is_empty() || BLOCKED_TITLES.contains(&bare) || error_title(bare) {
        return true;
    }
    if BLOCKED_TITLE_PREFIXES.iter().any(|p| bare.starts_with(p)) || login_lead(bare) {
        return true;
    }
    LOGIN_WORDS.contains(&bare)
        || parts(bare)
            .iter()
            .any(|p| LOGIN_WORDS.contains(&p.as_str()))
}

// `Sign in | Acme`, `Acme – Log in`: the pieces a title separator splits.
fn parts(t: &str) -> Vec<String> {
    let joined = SEPARATORS
        .iter()
        .fold(t.to_owned(), |s, sep| s.replace(sep, "\u{1}"));
    let piece = |p: &str| p.trim_matches([' ', '.', '!']).to_owned();
    joined
        .split('\u{1}')
        .map(piece)
        .filter(|p| !p.is_empty())
        .collect()
}

// `404`, `Error 403 - Forbidden`, `500: internal server error`.
fn error_title(t: &str) -> bool {
    let t = t.strip_prefix("error").map_or(t, str::trim_start);
    let Some(code) = ERROR_CODES.iter().find(|c| t.starts_with(**c)) else {
        return false;
    };
    let rest = t
        .get(code.len()..)
        .unwrap_or_default()
        .trim_start_matches([' ', '-', ':', '–', '|']);
    rest.is_empty()
        || BLOCKED_TITLES.contains(&rest)
        || rest == "internal server error"
        || rest == "bad gateway"
}

// `Sign in to Acme`, `Log in with Google`.
fn login_lead(t: &str) -> bool {
    let after = [
        "sign in ", "sign-in ", "signin ", "log in ", "log-in ", "login ",
    ]
    .iter()
    .find_map(|p| t.strip_prefix(p));
    after
        .is_some_and(|a| a.starts_with("to ") || a.starts_with("with ") || a == "to" || a == "with")
}

#[cfg(test)]
mod tests {
    use super::{login_wall, unusable_title};
    use crate::unfurl::policy::check;

    #[test]
    fn login_walls_are_identity_hosts_and_sign_in_paths() {
        let wall = |raw: &str| login_wall(&check(raw, &[]).unwrap());
        for raw in [
            "https://accounts.google.com/o/oauth2",
            "https://acme.okta.com/app",
            "https://login.acme.com/",
            "https://example.com/login",
            "https://example.com/en-us/signin/x",
            "https://example.com/users/sign_in?next=/",
            "https://example.com/oauth2.php",
        ] {
            assert!(wall(raw), "{raw}");
        }
        for raw in [
            "https://login.acme.com/docs",
            "https://example.com/blog/login-tips",
            "https://example.com/loginx",
            "https://example.com/english/login",
            "https://example.com/",
        ] {
            assert!(!wall(raw), "{raw}");
        }
    }

    #[test]
    fn unusable_titles_are_sign_in_challenge_and_error_pages() {
        for title in [
            "",
            "Sign in",
            "Sign in | Acme",
            "Acme – Log in",
            "Just a moment...",
            "Attention Required! | Cloudflare",
            "404",
            "Error 403 - Forbidden",
            "500: internal server error",
            "Sign in to Acme",
            "Log in with Google",
            "Access denied",
        ] {
            assert!(unusable_title(title), "{title}");
        }
        for title in [
            "How we sign in users",
            "Release notes 404 fixes",
            "Acme docs",
            "Signing in made easy",
        ] {
            assert!(!unusable_title(title), "{title}");
        }
    }
}
