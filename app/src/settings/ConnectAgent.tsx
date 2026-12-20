import { useRef, useState } from "react";

import { api } from "../api/client";
import { desktop } from "../host";
import { Link } from "../shell/router";
import { Button, CopyButton, useToast } from "../ui";
import { type AgentTarget, agentKeyName, agentPrompt } from "./agentPrompt";
import "./connect-agent.css";

/** The server this app talks to: the profile's server and pinned fingerprint in the desktop app, else the page's origin. */
export async function agentTarget(): Promise<AgentTarget> {
  if (desktop.isDesktop()) {
    const profile = await desktop.loadProfile();
    if (profile) return { url: profile.url, fingerprint: profile.fingerprint || null };
  }
  return { url: window.location.origin, fingerprint: null };
}

/** A key of its own for a coding agent and the prompt that holds it. */
export interface AgentKey {
  name: string;
  prompt: string;
}

/**
 * Makes a key of its own for a coding agent, with the person's own permissions, and the prompt that connects it:
 * one request per click. Connect an agent and Reconnect in My API keys share it. `onMade` runs after each new key.
 */
export function useAgentKey(onMade?: () => void) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  // One request per click, even when the button is pressed twice before it turns busy.
  const sending = useRef(false);
  // The prompt holds the key. It lives only here, so leaving the tab drops it for good, as with a new key.
  const [made, setMade] = useState<AgentKey | null>(null);
  const create = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const target = await agentTarget();
      const created = await api.post<{ token: string; name: string }>("/api/keys", { name: agentKeyName(new Date()) });
      setMade({ name: created.name, prompt: agentPrompt({ ...target, key: created.token, keyName: created.name }) });
      onMade?.();
    } catch (failure) {
      toast({ message: "Could not create the key", hint: failure instanceof Error ? failure.message : "", tone: "error" });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return { busy, made, create, clear: () => setMade(null) };
}

/** The prompt that connects an agent, wrapped so a phone needs no sideways scroll. */
export function AgentPromptText({ prompt }: { prompt: string }) {
  return (
    <pre className="connect-agent__prompt" tabIndex={0} aria-label="Prompt for your agent">
      {prompt}
    </pre>
  );
}

/** Settings → Connect an agent: one click makes a key of its own for a coding agent and the prompt that connects it. */
export function ConnectAgent() {
  const { busy, made, create, clear } = useAgentKey();
  if (!made) {
    return (
      <div className="stack connect-agent">
        <p className="settings__note">
          Connect a coding agent such as Claude Code, Codex or Cursor to this server. It gets an API key of its own and works as you, with your permissions,
          through MCP or the omzero CLI.
        </p>
        <div>
          <Button variant="primary" icon="key" busy={busy} onClick={() => void create()}>
            Create key and prompt
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="stack connect-agent">
      <p className="settings__note">
        Copy this prompt into your agent now. It holds the new key, which is shown only once. You can revoke “{made.name}” in{" "}
        <Link to="/settings/keys">My API keys</Link>.
      </p>
      <AgentPromptText prompt={made.prompt} />
      <div className="row">
        <CopyButton text={made.prompt} label="Copy prompt" />
        <Button size="sm" onClick={clear}>
          Done
        </Button>
      </div>
    </div>
  );
}
