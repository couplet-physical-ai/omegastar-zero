import type { ReactNode } from "react";

import { Icon } from "./Icon";

/**
 * The same thing as a terminal command and an agent's tool, folded away under a quiet line.
 * People see the page; whoever wants the command opens it.
 */
export function FromCode({ cli, mcp, className }: { cli: ReactNode; mcp: ReactNode; className?: string }) {
  return (
    <details className={className ? `ui-from-code ${className}` : "ui-from-code"}>
      <summary>
        <Icon name="chevronRight" size={13} />
        Use from a terminal or an agent
      </summary>
      <p className="ui-from-code__body">
        <span>
          CLI <code>{cli}</code>
        </span>
        <span>
          MCP <code>{mcp}</code>
        </span>
      </p>
    </details>
  );
}
