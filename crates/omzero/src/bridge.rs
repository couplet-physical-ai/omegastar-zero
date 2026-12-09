//! `omzero mcp`: a stdio MCP server that forwards every message to the profile's `/mcp`,
//! so desktop agents can add the server as a command.

use anyhow::{Context, Result};
use omz_profile::Profile;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderValue};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, stdin, stdout};

use crate::account::host_of;
use crate::client::resolve;

const SESSION: &str = "mcp-session-id";
const PROTOCOL: &str = "mcp-protocol-version";

#[derive(Debug)]
struct Bridge {
    url: String,
    http: reqwest::Client,
    authorization: Option<String>,
    session: Option<HeaderValue>,
    protocol: Option<HeaderValue>,
}

impl Bridge {
    fn new(profile: &Profile) -> Result<Self> {
        let authorization = profile
            .api_key
            .as_ref()
            .or(profile.session.as_ref())
            .map(|key| format!("Bearer {}", key.expose()));
        Ok(Self {
            url: format!("{}/mcp", profile.url.trim_end_matches('/')),
            http: omz_profile::pinned_client(profile.fingerprint.as_deref())?,
            authorization,
            session: None,
            protocol: None,
        })
    }

    /// Forwards one JSON-RPC message and returns the messages to write back.
    async fn forward(&mut self, message: &Value) -> Vec<Value> {
        match self.post(message).await {
            Ok(replies) => replies,
            Err(error) => match message.get("id") {
                Some(id) if message.get("method").is_some() => vec![json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {"code": -32603, "message": format!("{error:#}")}
                })],
                Some(_) | None => Vec::new(),
            },
        }
    }

    async fn post(&mut self, message: &Value) -> Result<Vec<Value>> {
        let mut request = self
            .http
            .post(&self.url)
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream")
            .body(message.to_string());
        if let Some(value) = &self.authorization {
            request = request.header(AUTHORIZATION, value);
        }
        for (name, value) in [(SESSION, &self.session), (PROTOCOL, &self.protocol)] {
            if let Some(value) = value {
                request = request.header(name, value);
            }
        }
        let response = request
            .send()
            .await
            .with_context(|| format!("cannot reach {}", self.url))?;
        if let Some(session) = response.headers().get(SESSION) {
            self.session = Some(session.clone());
        }
        let status = response.status();
        let text = response.text().await.context("reading the answer")?;
        if !status.is_success() {
            anyhow::bail!("{} answered {status}: {text}", self.url);
        }
        let replies = messages(&text);
        if let Some(version) = replies
            .iter()
            .find_map(|r| r.pointer("/result/protocolVersion").and_then(Value::as_str))
        {
            self.protocol = HeaderValue::from_str(version).ok();
        }
        Ok(replies)
    }
}

/// The JSON-RPC messages in a JSON body or in the `data:` lines of an event stream.
pub(crate) fn messages(text: &str) -> Vec<Value> {
    if let Ok(value) = serde_json::from_str::<Value>(text.trim()) {
        return match value {
            Value::Array(batch) => batch,
            Value::Null
            | Value::Bool(_)
            | Value::Number(_)
            | Value::String(_)
            | Value::Object(_) => vec![value],
        };
    }
    text.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|data| serde_json::from_str(data.trim()).ok())
        .collect()
}

pub(crate) async fn run() -> Result<()> {
    let mut bridge = Bridge::new(&resolve()?.profile)?;
    let mut lines = BufReader::new(stdin()).lines();
    let mut out = stdout();
    while let Some(line) = lines.next_line().await.context("reading stdin")? {
        if line.trim().is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(&line) {
            Ok(message) => message,
            Err(error) => {
                json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": error.to_string()}})
            }
        };
        let replies = if message.get("error").is_some() && message.get("id") == Some(&Value::Null) {
            vec![message]
        } else {
            bridge.forward(&message).await
        };
        for reply in replies {
            out.write_all(format!("{reply}\n").as_bytes())
                .await
                .context("writing stdout")?;
        }
        out.flush().await.context("writing stdout")?;
    }
    Ok(())
}

/// Ready-to-paste MCP client configuration for the profile in use.
pub(crate) fn config() -> Result<String> {
    let resolved = resolve()?;
    let profile = &resolved.profile;
    let name = format!(
        "omegastar-zero-{}",
        host_of(&profile.url).replace([':', '.'], "-")
    );
    let command = json!({"mcpServers": {&name: {
        "command": "omzero",
        "args": ["mcp"],
        "env": {"OMZ_PROFILE": resolved.name}
    }}});
    let http = json!({"mcpServers": {&name: {
        "type": "http",
        "url": format!("{}/mcp", profile.url.trim_end_matches('/')),
        "headers": {"Authorization": "Bearer ${OMZ_API_KEY}"}
    }}});
    let pretty = |v: &Value| serde_json::to_string_pretty(v).unwrap_or_else(|_never| v.to_string());
    let mut sections = vec![format!(
        "Command server (any MCP client; the pinned certificate is handled by omzero):\n\n{}\n",
        pretty(&command)
    )];
    if profile.fingerprint.is_none() {
        sections.push(format!(
            "HTTP server (clients that speak streamable HTTP; set OMZ_API_KEY to your key):\n\n{}\n",
            pretty(&http)
        ));
    }
    sections.push(format!(
        "Claude Code:\n\n  claude mcp add {name} --env OMZ_PROFILE={} -- omzero mcp\n",
        resolved.name
    ));
    let text = sections.join("\n");
    Ok(text)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::messages;

    #[test]
    fn reads_json_bodies_and_event_streams() {
        let cases = [
            ("{\"id\":1}", vec![json!({"id": 1})]),
            (
                "[{\"id\":1},{\"id\":2}]",
                vec![json!({"id": 1}), json!({"id": 2})],
            ),
            (
                "event: message\ndata: {\"method\":\"n\"}\n\ndata: {\"id\":3}\n\n",
                vec![json!({"method": "n"}), json!({"id": 3})],
            ),
            ("", Vec::new()),
        ];
        for (text, expected) in cases {
            assert_eq!(messages(text), expected, "{text}");
        }
    }
}
