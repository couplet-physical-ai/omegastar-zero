import { useRouter } from "../../shell/router";
import { useState } from "react";

import type { ApiError } from "../../api/client";
import { Button, IconButton, PageHeader } from "../../ui";
import type { ErpInfo } from "./types";

/** `erp.info` answers 404 `erp_not_installed` until an admin installs the books. */
export function isNotInstalled(error: ApiError | null | undefined): boolean {
  return error?.status === 404 && error.code === "erp_not_installed";
}

export type SetupReason = "missing" | "off" | "installing" | "error" | "unreachable";

export function setupReason(installed: boolean, enabled: boolean, info: ErpInfo | null, unreachable: boolean): SetupReason | null {
  if (!installed) return "missing";
  if (!enabled) return "off";
  if (unreachable) return "unreachable";
  if (info && !info.configured) return info.status === "error" ? "error" : "installing";
  return null;
}

const INSTALL = `omzero erp admin-install --data '{"company":{"name":"Your Company"}}'`;

const TITLES: Record<SetupReason, string> = {
  missing: "ERP is not set up on this server",
  off: "ERP is turned off",
  installing: "ERP is still being set up",
  error: "ERP setup did not finish",
  unreachable: "ERP is not answering",
};

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="erp-sub">
      <code>{text}</code>
      <IconButton
        icon={copied ? "check" : "copy"}
        size="sm"
        label={copied ? "Copied" : `Copy ${text}`}
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          }, () => undefined);
        }}
      />
    </span>
  );
}

/** What to do when there are no books to show yet: steps for admins, who to ask for everyone else. */
export function NotSetUp({ reason, isAdmin, detail, onRetry }: { reason: SetupReason; isAdmin: boolean; detail?: string | null; onRetry: () => void }) {
  const { navigate } = useRouter();
  const settings = (
    <Button variant="primary" onClick={() => navigate("/settings/modules")}>
      Open module settings
    </Button>
  );
  let body;
  if (!isAdmin) {
    body = (
      <>
        <p>
          {reason === "installing"
            ? "An admin has started setting it up. Purchase orders, bills, invoices and payments will appear here when it is ready."
            : "Ask an admin to set up ERP. Once it is ready you can raise purchase orders, enter bills, invoice customers and record payments here."}
        </p>
        <div>
          <Button onClick={onRetry}>Check again</Button>
        </div>
      </>
    );
  } else if (reason === "off") {
    body = (
      <>
        <p>The ERP service is installed but turned off. Turn it on in module settings; the books are kept while it is off.</p>
        <div className="erp-toolbar">{settings}</div>
      </>
    );
  } else if (reason === "installing" || reason === "error" || reason === "unreachable") {
    body = (
      <>
        <p>
          {reason === "installing"
            ? "The service is installed and its first setup is still running. It usually takes a few minutes."
            : reason === "error"
              ? "The service is installed but its setup stopped with an error."
              : "The service is on, but the server could not reach it."}
          {detail ? ` ${detail}` : ""}
        </p>
        <ol>
          <li>
            See where it is: <Command text="omzero erp admin-status" />
          </li>
          <li>
            Read its logs: <Command text="omzero erp admin-logs" />
          </li>
          {reason === "installing" ? null : (
            <li>
              Run setup again: <Command text={INSTALL} />
            </li>
          )}
        </ol>
        <div className="erp-toolbar">
          <Button variant="primary" onClick={onRetry}>
            Check again
          </Button>
        </div>
      </>
    );
  } else {
    body = (
      <>
        <p>ERP keeps your purchase orders, bills, invoices, payments and the ledger. Setting it up takes a few minutes and needs about 6 GB of disk for its image.</p>
        <ol>
          <li>
            Install it on the server with your company&apos;s name: <Command text={INSTALL} />
          </li>
          <li>
            Wait until it reports installed: <Command text="omzero erp admin-status" />
          </li>
          <li>Give people their ERP roles in Access: Purchase, Accounts, Approver or ERP admin. Everyone signs in with their own account, so the books record who did what.</li>
          <li>Come back here. Everyday work happens on this page.</li>
        </ol>
        <div className="erp-toolbar">
          {settings}
          <Button onClick={onRetry}>Check again</Button>
        </div>
      </>
    );
  }
  return (
    <section className="page erp-page">
      <PageHeader title="ERP" />
      <div className="erp-card erp-setup" role="region" aria-labelledby="erp-setup-title">
        <h2 className="erp-setup__title" id="erp-setup-title">
          {TITLES[reason]}
        </h2>
        {body}
      </div>
    </section>
  );
}
