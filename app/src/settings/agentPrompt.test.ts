import { describe, expect, it } from "vitest";

import { agentKeyName, agentProfile, agentPrompt, CLI_PACKAGE, hostName, pinsCertificate } from "./agentPrompt";

const KEY = "omz_k_0123456789abcdef";
const NAME = "Coding agent (Dec 20, 2026, 2:05 PM)";
const FP = "3f9a".repeat(16);

const trusted = agentPrompt({ url: "https://work.example.com/", fingerprint: null, key: KEY, keyName: NAME });
const pinned = agentPrompt({ url: "https://203.0.113.7:7443", fingerprint: FP, key: KEY, keyName: NAME });
const byAddress = agentPrompt({ url: "https://203.0.113.7:7443", fingerprint: null, key: KEY, keyName: NAME });

describe("agentPrompt", () => {
  it("names the server, the MCP endpoint with a bearer header, the CLI and the key", () => {
    expect(trusted).toContain("Server: https://work.example.com\n");
    expect(trusted).toContain(`API key: ${KEY}\n`);
    expect(trusted).toContain("streamable HTTP at https://work.example.com/mcp.");
    expect(trusted).toContain(`claude mcp add --transport http omegastar-zero https://work.example.com/mcp --header "Authorization: Bearer ${KEY}"`);
    expect(trusted).toContain(`npm install -g ${CLI_PACKAGE}`);
    expect(trusted).toContain(`omzero login https://work.example.com --api-key ${KEY} --profile work.example.com-agent`);
    expect(trusted).toContain("claude mcp add omegastar-zero --env OMZ_PROFILE=work.example.com-agent -- omzero mcp");
    expect(trusted).toContain("OMZ_PROFILE=work.example.com-agent omzero api GET /api/me");
    expect(trusted).toContain("https://work.example.com/api/openapi.json");
    expect(trusted).not.toContain("Certificate:");
    expect(trusted).not.toContain("--fingerprint");
  });

  it("gives the HTTP clients' JSON entry as the docs write it", () => {
    const entry = { mcpServers: { "omegastar-zero": { type: "http", url: "https://work.example.com/mcp", headers: { Authorization: `Bearer ${KEY}` } } } };
    const indented = JSON.stringify(entry, null, 2)
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
    expect(trusted).toContain(indented);
  });

  it("tells the agent to keep the key secret and where the person deletes it", () => {
    for (const prompt of [trusted, pinned, byAddress]) {
      expect(prompt).toContain("Keep the key secret. Never commit it");
      expect(prompt).toContain("print it in logs");
      expect(prompt).toContain(`Settings → My API keys, where it is named "${NAME}"`);
    }
  });

  it("says what the agent can do and that it acts as the person", () => {
    expect(trusted).toContain("work there as me, with my permissions");
    expect(trusted).toContain("Every operation of every module that is turned on is an MCP tool and an omzero command");
    expect(trusted).toContain("whoami and list_modules");
  });

  it("connects through omzero with the pin when the server pins a self-signed certificate", () => {
    expect(pinned).toContain(`Certificate: self-signed, pinned by its SHA-256 fingerprint ${FP}`);
    expect(pinned).toContain(`omzero login https://203.0.113.7:7443 --api-key ${KEY} --fingerprint ${FP} --profile 203.0.113.7-agent`);
    expect(pinned).toContain("claude mcp add omegastar-zero --env OMZ_PROFILE=203.0.113.7-agent -- omzero mcp");
    expect(pinned).toContain('env = { OMZ_PROFILE = "203.0.113.7-agent" }');
    expect(pinned).not.toContain("--transport http");
    expect(pinned).not.toContain("Authorization: Bearer");
  });

  it("asks the person to confirm the fingerprint when the app reaches the server by address without knowing it", () => {
    expect(byAddress).toContain("Certificate: self-signed. omzero login shows its SHA-256 fingerprint; ask me to confirm it");
    expect(byAddress).toContain(`omzero login https://203.0.113.7:7443 --api-key ${KEY} --profile 203.0.113.7-agent`);
    expect(byAddress).not.toContain("--transport http");
  });

  it("puts the key in the prompt and nowhere it does not belong", () => {
    // Once each in: the key line, the login command, and for HTTP the Claude Code command and the JSON entry.
    expect(trusted.split(KEY).length - 1).toBe(4);
    expect(pinned.split(KEY).length - 1).toBe(2);
  });
});

describe("helpers", () => {
  it("tells a pinned server apart from one with a domain", () => {
    expect(pinsCertificate({ url: "https://work.example.com", fingerprint: null })).toBe(false);
    expect(pinsCertificate({ url: "https://work.example.com", fingerprint: FP })).toBe(true);
    expect(pinsCertificate({ url: "https://203.0.113.7:7443", fingerprint: null })).toBe(true);
    expect(pinsCertificate({ url: "https://[2001:db8::7]:7443", fingerprint: null })).toBe(true);
    expect(pinsCertificate({ url: "https://10.example.com", fingerprint: null })).toBe(false);
    // Plain HTTP, as behind a proxy on a private network, has no certificate to pin.
    expect(pinsCertificate({ url: "http://192.0.2.7:8080", fingerprint: null })).toBe(false);
  });

  it("names the profile after the host, without IPv6 brackets", () => {
    expect(hostName("https://[2001:db8::7]:7443")).toBe("2001:db8::7");
    expect(agentProfile("https://work.example.com:8443")).toBe("work.example.com-agent");
  });

  it("names the key for its use and the time it was made", () => {
    const name = agentKeyName(new Date(2026, 11, 20, 14, 5));
    expect(name.startsWith("Coding agent (")).toBe(true);
    expect(name).toContain("2026");
    expect(name.length).toBeLessThanOrEqual(100);
  });
});
