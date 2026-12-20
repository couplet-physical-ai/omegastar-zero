// The two pages a module shows instead of its work: it is not ready (not installed yet, being installed, turned off,
// not answering), or the person has no access. Every module uses these two, with one wording for each state.
import { type ReactNode, useEffect } from "react";

import { Button, cx } from "./controls";
import { Icon, type IconName } from "./Icon";
import { PageHeader } from "./layout";

/**
 * Why a module cannot show its work yet: not installed yet, being installed, starting,
 * busy with an install or a removal, turned off, or not answering.
 * The page tries again by itself while it waits.
 */
export type NotReadyState = "not_installed" | "installing" | "starting" | "busy" | "off" | "down";

/** A button on a not-ready page. */
export interface StateAction {
  label: string;
  onClick: () => void;
  busy?: boolean;
}

export interface ModuleNotReadyProps {
  /** The module's name, as its page header shows it. */
  title: string;
  /** One short line on what the module does, shown only while it is not installed. */
  about?: ReactNode;
  state: NotReadyState;
  /** Admins get the action, the details link and the terminal steps; everyone else gets who to ask. */
  admin: boolean;
  /** The admin's one primary action: Install X, Turn X on or Try again. */
  action?: StateAction;
  /** A secondary link to the settings an install needs, such as the size of Drive or ERP's company name. */
  details?: StateAction;
  /** A fact under the state, such as why the last install stopped or that the files are kept. */
  note?: ReactNode;
  /** Commands for a terminal, folded away under "From a terminal". */
  terminal?: ReactNode;
  icon?: IconName;
  /** The module's page class, so its page layout still applies. */
  className?: string;
}

/** The state line: "Drive is not installed yet". */
export function notReadyLine(title: string, state: NotReadyState): string {
  switch (state) {
    case "not_installed":
      return `${title} is not installed yet`;
    case "installing":
      return `${title} is being installed…`;
    case "starting":
      return `${title} is starting…`;
    case "busy":
      return `${title} is busy with an install or a removal…`;
    case "off":
      return `${title} is turned off`;
    default:
      return `${title} does not answer`;
  }
}

const waits = (state: NotReadyState): boolean => state !== "not_installed" && state !== "off";

/** The line under the state: what happens next, or who to ask. */
export function notReadyHint(state: NotReadyState, admin: boolean): string | null {
  if (waits(state)) return "This page tries again by itself.";
  if (admin) return null;
  return state === "off" ? "Ask an admin to turn it on." : "Ask an admin to install it.";
}

/** Calls `retry` every `ms` while `active`, as a not-ready page promises ("This page tries again by itself"). */
export function useRetryWhile(active: boolean, retry: () => void, ms: number): void {
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(retry, ms);
    return () => clearInterval(timer);
  }, [active, retry, ms]);
}

/** A module's page while it cannot show its work: its title, what it does, the state, and the way forward. */
export function ModuleNotReady({ title, about, state, admin, action, details, note, terminal, icon = "box", className }: ModuleNotReadyProps) {
  const hint = notReadyHint(state, admin);
  return (
    <section className={cx("page ui-state-page", className)}>
      <PageHeader title={title} />
      <div className="ui-empty ui-state" role={waits(state) ? "status" : undefined}>
        <span className="ui-empty__icon">
          <Icon name={icon} size={20} />
        </span>
        <h2 className="ui-empty__title">{notReadyLine(title, state)}</h2>
        {/* No tagline under the title: what a module does is said only where someone decides to install it. */}
        {state === "not_installed" && about ? <p className="ui-empty__body">{about}</p> : null}
        {hint ? <p className="ui-empty__body">{hint}</p> : null}
        {note ? <div className="ui-empty__body ui-state__note">{note}</div> : null}
        {admin && (action || details) ? (
          <div className="ui-empty__action ui-state__actions">
            {action ? (
              <Button variant="primary" busy={action.busy} onClick={action.onClick}>
                {action.label}
              </Button>
            ) : null}
            {details ? (
              <button type="button" className="ui-state__link" onClick={details.onClick}>
                {details.label}
              </button>
            ) : null}
          </div>
        ) : null}
        {admin && terminal ? (
          <details className="ui-state__more">
            <summary>
              <Icon name="chevronRight" size={14} />
              From a terminal
            </summary>
            <div className="ui-state__more-body">{terminal}</div>
          </details>
        ) : null}
      </div>
    </section>
  );
}

export interface NoAccessProps {
  /** The module's name, as its page header shows it. */
  title: string;
  /** What to ask an admin for, in plain words: "Drive access", "a Purchase, Accounts or Approver role". */
  permission: string;
  /** What the person lacks, when "<title> access" reads badly: "access to these settings". */
  what?: string;
  /** What the module does. Not shown: a page someone may not use says only who to ask. */
  about?: ReactNode;
  /** Only the notice, without a page header, for a tab inside a page that has one. */
  bare?: boolean;
  /** The module's page class, so its page layout still applies. */
  className?: string;
}

/** A module's page for a person who may not use it: who to ask, and for what. */
export function NoAccess({ title, permission, what, className, bare = false }: NoAccessProps) {
  const notice = (
    <div className="ui-empty ui-state">
      <span className="ui-empty__icon">
        <Icon name="lock" size={20} />
      </span>
      <h2 className="ui-empty__title">{`You have no ${what ?? `${title} access`} yet`}</h2>
      <p className="ui-empty__body">{`Ask an admin to give you ${permission} in Access.`}</p>
    </div>
  );
  // Inside a page that already has its header (a Settings tab), the notice stands alone.
  if (bare) return notice;
  return (
    <section className={cx("page ui-state-page", className)}>
      <PageHeader title={title} />
      {notice}
    </section>
  );
}
