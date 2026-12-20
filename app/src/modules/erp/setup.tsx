import { useState } from "react";

import type { ApiError } from "../../api/client";
import { moduleIcon } from "../../shell/nav";
import { FormDialog, IconButton, ModuleNotReady, type NotReadyState, TextField, useForm, useRetryWhile } from "../../ui";
import { useTurnModuleOn } from "../../ui/moduleSwitch";
import { erpApi } from "./api";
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

/** What ERP does, in the line under its title while it cannot open. */
export const ABOUT = "Purchase orders, bills, invoices, payments and the ledger.";
/** How often an ERP that is installing or not answering is asked again; tests shorten it. */
export const readyTiming = { retryMs: 5000 };

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="erp-command">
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

/** The same steps from a terminal, folded under the page for admins who prefer one. */
function TerminalSteps({ install }: { install: boolean }) {
  return (
    <ol className="erp-terminal">
      {install ? (
        <li>
          Install it with your company&apos;s name: <Command text={INSTALL} />
        </li>
      ) : null}
      <li>
        See where it is: <Command text="omzero erp admin-status" />
      </li>
      <li>
        Read its logs: <Command text="omzero erp admin-logs" />
      </li>
    </ol>
  );
}

/** Asks for the company ERP keeps the books of, then starts the install (`erp.admin_install`). */
export function InstallDialog({ onClose, onStarted }: { onClose: () => void; onStarted: () => void }) {
  const form = useForm({
    formKey: null,
    initial: { name: "" },
    rules: { name: { label: "Company name", required: true, maxLength: 140 } },
    serverFields: { "company.name": "name" },
    onSubmit: (values: { name: string }) => erpApi.adminInstall({ company: { name: values.name.trim() } }),
    onSuccess: onStarted,
  });
  return (
    <FormDialog form={form} title="Install ERP" submit="Install" onClose={onClose} description="Installing takes a few minutes and about 6 GB of disk.">
      <TextField name="name" label="Company name" hint="The company ERP keeps the books of, as it appears on orders and invoices." autoComplete="organization" />
    </FormDialog>
  );
}

/** ERP's page while there are no books to show yet: the install for admins, who to ask for everyone else. */
export function NotSetUp({ reason, isAdmin, detail, onRetry }: { reason: SetupReason; isAdmin: boolean; detail?: string | null; onRetry: () => void }) {
  const [installing, setInstalling] = useState(false);
  const turnOn = useTurnModuleOn("erp", "ERP");
  useRetryWhile(reason === "installing" || reason === "unreachable", onRetry, readyTiming.retryMs);
  const state: NotReadyState = reason === "missing" || reason === "error" ? "not_installed" : reason === "off" ? "off" : reason === "installing" ? "installing" : "down";
  const install = { label: reason === "error" ? "Try the install again" : "Install ERP", onClick: () => setInstalling(true) };
  const action = state === "not_installed" ? install : state === "off" ? turnOn : state === "down" ? { label: "Try again", onClick: onRetry } : undefined;
  const note =
    reason === "off"
      ? "The books are kept while it is off."
      : reason === "error" && isAdmin
        ? `The last install stopped.${detail ? ` ${detail}` : ""}`
        : reason === "unreachable" && isAdmin && detail
          ? detail
          : undefined;
  return (
    <>
      <ModuleNotReady
        title="ERP"
        about={ABOUT}
        icon={moduleIcon("erp")}
        className="erp-page"
        state={state}
        admin={isAdmin}
        action={action}
        note={note}
        terminal={reason === "off" ? undefined : <TerminalSteps install={state === "not_installed"} />}
      />
      {installing ? (
        <InstallDialog
          onClose={() => setInstalling(false)}
          onStarted={() => {
            setInstalling(false);
            onRetry();
          }}
        />
      ) : null}
    </>
  );
}
