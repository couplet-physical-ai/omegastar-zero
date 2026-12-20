import { useEffect, useState } from "react";

import { Field, Select } from "../../ui";
import { CopyButton } from "../../ui/copy";
import { agentTarget } from "../../settings/ConnectAgent";

/** The curl and omzero lines for calling a connection, filled in with this server's address and a real connection's slug. */
export function CallExamples({ connections }: { connections: readonly { slug: string; name: string }[] }) {
  const [origin, setOrigin] = useState(window.location.origin);
  const [slug, setSlug] = useState(connections[0]?.slug ?? "");
  useEffect(() => {
    let live = true;
    void agentTarget().then((target) => live && setOrigin(target.url.replace(/\/+$/, "")));
    return () => {
      live = false;
    };
  }, []);
  // A deleted connection drops out of the list, so fall back to the first one left.
  const shown = connections.some((item) => item.slug === slug) ? slug : (connections[0]?.slug ?? "");
  // Double quotes, so the shell puts the key in place of $OMZ_API_KEY.
  const curl = `curl -H "Authorization: Bearer $OMZ_API_KEY" \\\n'${origin}/api/v1/connections/${shown}/proxy/v1/items'`;
  const cli = `omzero connections proxy path ${shown} v1/items`;
  return (
    <div className="connections-examples">
      {connections.length > 1 ? (
        <div className="connections-examples__pick">
          <Field label="Connection">
            <Select options={connections.map((item) => ({ value: item.slug, label: item.name && item.name !== item.slug ? `${item.name} (${item.slug})` : item.slug }))} value={shown} onChange={setSlug} />
          </Field>
        </div>
      ) : null}
      <div>
        <h3>curl</h3>
        <pre>{curl}</pre>
        <CopyButton text={curl} />
      </div>
      <div>
        <h3>omzero</h3>
        <pre>{cli}</pre>
        <CopyButton text={cli} />
      </div>
      <p>
        MCP tool: <code>connections_proxy</code>
      </p>
    </div>
  );
}
