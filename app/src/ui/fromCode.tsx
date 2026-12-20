import { CopyButton } from "./copy";
import { Icon } from "./Icon";

/**
 * A terminal command, and the same thing as an agent's tool, folded away under a quiet line.
 * People see the page; whoever wants the command opens it and copies it exactly.
 * `summary` names the fold when it is not the usual one, such as what to do when everyone is locked out.
 */
export function FromCode({
  cli,
  mcp,
  summary = "Use from a terminal or an agent",
  open = false,
  className,
}: {
  cli: string;
  mcp?: string;
  summary?: string;
  open?: boolean;
  className?: string;
}) {
  return (
    <details className={className ? `ui-from-code ${className}` : "ui-from-code"} open={open}>
      <summary>
        <Icon name="chevronRight" size={13} />
        {summary}
      </summary>
      <div className="ui-from-code__body">
        <span className="ui-from-code__line">
          <span>
            CLI <code>{cli}</code>
          </span>
          <CopyButton text={cli} />
        </span>
        {mcp ? (
          <span className="ui-from-code__line">
            <span>
              MCP <code>{mcp}</code>
            </span>
            <CopyButton text={mcp} />
          </span>
        ) : null}
      </div>
    </details>
  );
}
