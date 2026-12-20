import { useEffect, useState } from "react";

import { api } from "../../api/client";
import { useRouter } from "../../shell/router";
import { useGate } from "../../shell/gate";
import { Button, EmptyState, PageHeader, Skeleton, Tabs } from "../../ui";
import { useExpenseAccess } from "./access";
import { PoliciesTab, SettingsTab } from "./admin";
import { errorText, type Filters, type Policy } from "./api";
import "./expenses.css";
import { ExpensesTab } from "./list";
import { ImportExportTab } from "./tools";

/** The path of a tab: the list is the module root. */
const tabPath = (id: string) => (id === "expenses" ? "/expenses" : `/expenses/${id}`);

export default function ExpensesPage() {
  const { admin: isAdmin } = useExpenseAccess();
  const policy = useGate("expenses", () => api.get<Policy>("/api/v1/expenses/policy"), "policy");
  const { path, navigate } = useRouter();
  const [filters, setFilters] = useState<Filters>({ person: "", category: "", status: "", month: "" });
  const tabs = [
    { id: "expenses", label: "Expenses" },
    { id: "tools", label: "Import and export" },
    ...(isAdmin ? [{ id: "policies", label: "Policies" }, { id: "settings", label: "Settings" }] : []),
  ];
  const slug = path.split("/")[2] ?? "";
  const tab = tabs.find((t) => t.id === slug)?.id ?? "expenses";
  // The list is /expenses; any other path under it that names no tab goes back there.
  useEffect(() => {
    if (path !== tabPath(tab)) navigate(tabPath(tab), { replace: true });
  }, [path, tab, navigate]);
  return (
    <section>
      <PageHeader title="Expenses" />
      <Tabs label="Expenses sections" tabs={tabs} value={tab} onChange={(next) => navigate(tabPath(next))} />
      <div role="tabpanel" aria-label={tabs.find((t) => t.id === tab)?.label as string}>
        {policy.error && policy.error.status === 403 ? (
          <EmptyState title="You have no Expenses access yet" body="Ask an admin to give you Expenses access in Access." />
        ) : policy.error ? (
          <EmptyState title="Could not load the expenses" body={errorText(policy.error)} action={<Button onClick={policy.reload}>Try again</Button>} />
        ) : tab === "expenses" ? (
          // The list loads alongside the policy: it does not wait for it.
          <ExpensesTab policy={policy.data} filters={filters} setFilters={setFilters} />
        ) : !policy.data ? (
          <Skeleton />
        ) : tab === "tools" ? (
          <ImportExportTab filters={filters} />
        ) : tab === "policies" && isAdmin ? (
          <PoliciesTab policy={policy.data} onSaved={policy.reload} />
        ) : tab === "settings" && isAdmin ? (
          <SettingsTab />
        ) : null}
      </div>
    </section>
  );
}
