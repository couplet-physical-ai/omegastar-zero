//! `omzero login` and `omzero profile …`.

use std::io::{self, BufRead, IsTerminal, Write};

use anyhow::{Context, Result, bail};
use clap::Subcommand;
use omz_profile::{
    Certificate, Overrides, PREFIX, PairingCode, Profile, Profiles, Secret, connect,
    probe_certificate,
};
use serde_json::{Value, json};

use crate::client::{Auth, Client, request, usage};

#[derive(Debug, Subcommand)]
pub(crate) enum ProfileCommand {
    /// List profiles; `*` marks the current one
    List,
    /// Make a profile the current one
    Use { name: String },
    /// Show a profile, the current one by default, with its secrets shortened
    Show { name: Option<String> },
    /// Forget a profile
    Remove { name: String },
}

/// The host of `url`, used to name profiles and keys.
pub(crate) fn host_of(url: &str) -> String {
    let rest = url.split("://").last().unwrap_or(url);
    let authority = rest.split('/').next().unwrap_or(rest);
    let host = if let Some(v6) = authority.strip_prefix('[') {
        v6.split(']').next().unwrap_or(v6)
    } else {
        authority.split(':').next().unwrap_or(authority)
    };
    host.to_owned()
}

fn short(secret: Option<&Secret>) -> String {
    secret.map_or_else(String::new, |s| {
        let shown: String = s.expose().chars().take(10).collect();
        format!("{shown}…")
    })
}

/// Whether to trust a certificate that no trusted authority signed without asking.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Trust {
    Yes,
    Ask,
}

/// The URL and pin for `login`: from a pairing code, the given fingerprint, or the server's
/// certificate after confirmation.
pub(crate) async fn server(
    target: String,
    fingerprint: Option<String>,
    trust: Trust,
) -> Result<(String, Option<String>)> {
    if target.trim().starts_with(PREFIX) {
        let code: PairingCode = target.parse().map_err(|error| usage(format!("{error}")))?;
        let connected = connect(&code).await?;
        return Ok((connected.url, Some(code.fingerprint)));
    }
    let url = target.trim_end_matches('/').to_owned();
    if fingerprint.is_some() || !url.starts_with("https://") {
        return Ok((url, fingerprint));
    }
    match probe_certificate(&url).await? {
        Certificate::Trusted => Ok((url, None)),
        Certificate::Untrusted { fingerprint } => {
            eprintln!(
                "{url} presents a certificate no trusted authority signed.\n\
                 SHA-256 fingerprint: {}\n\
                 Compare it with the fingerprint `sudo omzero status` prints on the server.",
                colons(&fingerprint)
            );
            confirm(trust)?;
            Ok((url, Some(fingerprint)))
        }
    }
}

/// `ab12…` as `AB:12:…`, the way openssl prints fingerprints.
pub(crate) fn colons(hex: &str) -> String {
    hex.as_bytes()
        .chunks(2)
        .map(|pair| String::from_utf8_lossy(pair).to_uppercase())
        .collect::<Vec<_>>()
        .join(":")
}

#[cfg_attr(test, mutants::skip)]
fn confirm(trust: Trust) -> Result<()> {
    if trust == Trust::Yes {
        return Ok(());
    }
    if !io::stdin().is_terminal() {
        return Err(usage(
            "pass --yes to trust this certificate, or --fingerprint <sha256> to pin it",
        )
        .into());
    }
    eprint!("Trust this certificate and pin it in the profile? [y/N] ");
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().lock().read_line(&mut answer)?;
    if matches!(answer.trim(), "y" | "Y" | "yes") {
        Ok(())
    } else {
        bail!("cancelled")
    }
}

pub(crate) struct Login {
    pub(crate) url: String,
    pub(crate) fingerprint: Option<String>,
    pub(crate) email: String,
    pub(crate) password: String,
    pub(crate) profile: Option<String>,
}

/// Signs in, makes a personal API key named after this machine's view of the host, saves the profile.
pub(crate) async fn login(args: Login) -> Result<()> {
    let base = Profile {
        url: args.url.trim_end_matches('/').to_owned(),
        fingerprint: args.fingerprint.filter(|f| !f.is_empty()),
        ..Profile::default()
    };
    let host = host_of(&base.url);
    let answer = Client::new(base.clone())?
        .send(
            &request(
                "POST",
                "/api/auth/login",
                Some(json!({"email": args.email, "password": args.password})),
            ),
            Auth::Best,
        )
        .await?;
    let session = text(&answer, "/session")?;
    let signed_in = Profile {
        session: Some(Secret::new(session)),
        ..base
    };
    let key = Client::new(signed_in.clone())?
        .send(
            &request(
                "POST",
                "/api/keys",
                Some(json!({"name": format!("omzero {host}")})),
            ),
            Auth::Best,
        )
        .await?;
    let profile = Profile {
        api_key: Some(Secret::new(text(&key, "/token")?)),
        ..signed_in
    };
    let name = args.profile.unwrap_or(host);
    save(&name, profile)?;
    println!("Signed in to {} as profile {name}.", args.url);
    Ok(())
}

fn text(value: &Value, pointer: &str) -> Result<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .with_context(|| format!("the server's answer has no {pointer}: {value}"))
}

/// Adds or replaces profile `name`, makes it current and writes the file.
pub(crate) fn save(name: &str, profile: Profile) -> Result<()> {
    let mut profiles = Profiles::load()?;
    profiles.upsert(name, profile);
    profiles.save()?;
    Ok(())
}

pub(crate) fn profile(command: ProfileCommand) -> Result<()> {
    let mut profiles = Profiles::load()?;
    match command {
        ProfileCommand::List => {
            let current = profiles.current_name(&Overrides::from_env()).to_owned();
            for (name, p) in &profiles.profiles {
                let mark = if *name == current { "*" } else { " " };
                println!("{mark} {name:20} {}", p.url);
            }
        }
        ProfileCommand::Use { name } => {
            if !profiles.profiles.contains_key(&name) {
                return Err(usage(format!("no profile named {name}")).into());
            }
            profiles.current = Some(name);
            profiles.save()?;
        }
        ProfileCommand::Show { name } => {
            let name =
                name.unwrap_or_else(|| profiles.current_name(&Overrides::from_env()).to_owned());
            let p = profiles
                .profiles
                .get(&name)
                .ok_or_else(|| usage(format!("no profile named {name}")))?;
            println!("name         {name}");
            println!("url          {}", p.url);
            println!(
                "fingerprint  {}",
                p.fingerprint.as_deref().unwrap_or_default()
            );
            println!("api_key      {}", short(p.api_key.as_ref()));
            println!("session      {}", short(p.session.as_ref()));
            println!("setup_token  {}", short(p.setup_token.as_ref()));
        }
        ProfileCommand::Remove { name } => {
            if profiles.profiles.remove(&name).is_none() {
                return Err(usage(format!("no profile named {name}")).into());
            }
            if profiles.current.as_deref() == Some(name.as_str()) {
                profiles.current = None;
            }
            profiles.save()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{colons, host_of};

    #[test]
    fn fingerprints_print_like_openssl() {
        assert_eq!(colons("ab12cd"), "AB:12:CD");
        assert_eq!(colons(""), "");
    }

    #[test]
    fn hosts_of_urls() {
        let cases = [
            ("https://203.0.113.7:7443", "203.0.113.7"),
            ("https://work.example.com/", "work.example.com"),
            ("https://[2001:db8::1]:7443/x", "2001:db8::1"),
            ("work.example.com", "work.example.com"),
        ];
        for (url, host) in cases {
            assert_eq!(host_of(url), host, "{url}");
        }
    }
}
