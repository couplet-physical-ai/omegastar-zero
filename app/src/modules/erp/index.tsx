import { useEffect, useRef, useState } from "react";

import { isEnabled } from "../../shell/nav";
import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, PageHeader, Select, Skeleton, Tabs, useToast } from "../../ui";
import { erpApi } from "./api";
import { ApprovalsView } from "./approvals";
import { DetailPanel, deskLink } from "./detail";
import { BillForm, CustomerForm, InvoiceForm, ItemForm, PaymentForm, PurchaseOrderForm, SupplierForm } from "./forms";
import { DOCTYPE_TAB, LIST_KINDS, type ListTab, type TabId, canCreate, parseRoute, routePath, tabLabel, tabsFor } from "./kinds";
import { ListView } from "./list";
import { errorText } from "./parts";
import { ReportsView } from "./reports";
import { NotSetUp, isNotInstalled, setupReason } from "./setup";
import { rowElement } from "./table";
import type { DoctypeSlug, ErpInfo } from "./types";
import "./erp.css";

/** The id of the server module that serves ERP. */
export const ERP_MODULE = "erp";

function tabCount(tab: TabId, info: ErpInfo): number | undefined {
  const count = tab === "approvals" ? info.counts?.approvals : tab === "reports" ? undefined : info.counts?.[LIST_KINDS[tab].count];
  return tab === "approvals" && !count ? undefined : count;
}

function TabText({ tab, info }: { tab: TabId; info: ErpInfo }) {
  const count = tabCount(tab, info);
  return (
    <>
      {tabLabel(tab)}
      {count !== undefined ? (
        <span className={tab === "approvals" ? "erp-tab-count erp-tab-count--due" : "erp-tab-count"}>
          <span className="erp-sr"> (</span>
          {count}
          <span className="erp-sr">)</span>
        </span>
      ) : null}
    </>
  );
}

function Workspace({ info, onChanged }: { info: ErpInfo; onChanged: () => void }) {
  const { path, navigate } = useRouter();
  const toast = useToast();
  const route = parseRoute(path);
  const tabs = tabsFor(info);
  const fallback: TabId = info.can.approve && (info.counts?.approvals ?? 0) > 0 ? "approvals" : "purchase-orders";
  const tab = route.tab && tabs.includes(route.tab) ? route.tab : null;
  const [version, setVersion] = useState(0);
  const [creating, setCreating] = useState<ListTab | null>(null);
  const returnTo = useRef<string | null>(null);

  useEffect(() => {
    if (!tab) navigate(routePath(fallback), { replace: true });
  }, [tab, fallback, navigate]);

  const listTab = tab && tab !== "approvals" && tab !== "reports" ? tab : null;
  const kind = listTab ? LIST_KINDS[listTab] : null;
  const detailId = listTab ? route.id : null;

  useEffect(() => {
    if (detailId || !returnTo.current) return undefined;
    const key = returnTo.current;
    returnTo.current = null;
    const timer = setTimeout(() => rowElement(document.querySelector(".erp-main"), key)?.focus());
    return () => clearTimeout(timer);
  }, [detailId]);

  if (!tab) return null;

  const changed = () => {
    setVersion((n) => n + 1);
    onChanged();
  };
  const open = (doctype: DoctypeSlug, id: string) => navigate(routePath(DOCTYPE_TAB[doctype], id));
  const create = kind && canCreate(kind, info) ? () => setCreating(kind.tab) : null;
  const saved = (doctype: DoctypeSlug, id: string, label: string) => {
    setCreating(null);
    toast({ message: label, tone: "ok" });
    changed();
    open(doctype, id);
  };

  const facts = [info.company, info.currency].filter((fact): fact is string => Boolean(fact));
  if (info.user) facts.push(`Signed in to the books as ${info.user.name}`);
  const description = (
    <span className="erp-sub">
      {facts.map((fact, index) => (
        <span key={fact} className={info.user && index === facts.length - 1 ? "erp-sub__user" : undefined}>
          {index ? (
            <span className="erp-sub__sep" aria-hidden="true">
              ·{" "}
            </span>
          ) : null}
          {fact}
        </span>
      ))}
    </span>
  );

  return (
    <section className="page erp-page">
      <PageHeader
        title="ERP"
        description={description}
        actions={
          <>
            {deskLink(info.desk_url)}
            {create && kind ? (
              <Button variant="primary" icon="plus" onClick={create}>
                {kind.tab === "payments" ? "Record payment" : `New ${kind.noun}`}
              </Button>
            ) : null}
          </>
        }
      />
      <Tabs
        label="ERP sections"
        value={tab}
        onChange={(next) => navigate(routePath(next as TabId))}
        tabs={tabs.map((id) => ({ id, label: <TabText tab={id} info={info} /> }))}
      />
      <label className="erp-section-pick">
        <span className="erp-sr">ERP section</span>
        <Select
          value={tab}
          onChange={(next) => navigate(routePath(next as TabId))}
          options={tabs.map((id) => {
            const count = tabCount(id, info);
            return { value: id, label: count === undefined ? tabLabel(id) : `${tabLabel(id)} (${count})` };
          })}
        />
      </label>
      <div className={detailId ? "erp-body erp-body--detail" : "erp-body"} role="tabpanel" aria-label={tabLabel(tab)}>
        {tab === "approvals" ? (
          <ApprovalsView version={version} onOpen={open} onChanged={changed} />
        ) : tab === "reports" ? (
          <ReportsView />
        ) : kind ? (
          <ListView
            key={kind.tab}
            kind={kind}
            selected={detailId}
            version={version}
            onOpen={(id) => {
              if (id === detailId) return;
              navigate(routePath(kind.tab, id), { replace: Boolean(detailId) });
            }}
            onCreate={create}
          />
        ) : null}
        {kind && detailId ? (
          <DetailPanel
            key={`${kind.doctype}/${detailId}`}
            info={info}
            doctype={kind.doctype}
            id={detailId}
            version={version}
            onClose={() => {
              returnTo.current = detailId;
              navigate(routePath(kind.tab));
            }}
            onChanged={changed}
            onOpen={open}
          />
        ) : null}
      </div>
      {creating === "purchase-orders" ? (
        <PurchaseOrderForm info={info} onClose={() => setCreating(null)} onSaved={(po) => saved("purchase_order", po.id, `${po.id} saved as a draft`)} />
      ) : creating === "bills" ? (
        <BillForm info={info} onClose={() => setCreating(null)} onSaved={(bill) => saved("bill", bill.id, `${bill.id} saved as a draft`)} />
      ) : creating === "invoices" ? (
        <InvoiceForm info={info} onClose={() => setCreating(null)} onSaved={(invoice) => saved("invoice", invoice.id, `${invoice.id} saved as a draft`)} />
      ) : creating === "payments" ? (
        <PaymentForm target={null} onClose={() => setCreating(null)} onSaved={(payment) => saved("payment", payment.id, `Payment ${payment.id} recorded`)} />
      ) : creating === "suppliers" ? (
        <SupplierForm info={info} onClose={() => setCreating(null)} onSaved={(supplier) => saved("supplier", supplier.id, `${supplier.name} added`)} />
      ) : creating === "customers" ? (
        <CustomerForm info={info} onClose={() => setCreating(null)} onSaved={(customer) => saved("customer", customer.id, `${customer.name} added`)} />
      ) : creating === "items" ? (
        <ItemForm info={info} onClose={() => setCreating(null)} onSaved={(item) => saved("item", item.id, `${item.id} added`)} />
      ) : null}
    </section>
  );
}

/** ERP: purchase orders, bills, invoices, payments, suppliers, customers, items and reports, on top of the ERP service. */
export default function ErpPage() {
  const { modules, isAdmin } = useSession();
  const known = modules !== null;
  const installed = known ? modules.some((module) => module.id === ERP_MODULE) : true;
  const enabled = known ? isEnabled(modules, ERP_MODULE) : true;
  const loaded = useLoad(() => (installed && enabled ? erpApi.info() : Promise.resolve(null)), `${installed}/${enabled}`);
  const info = loaded.data ?? null;
  const error = loaded.error;
  const missing = isNotInstalled(error) && !info;
  const unreachable = Boolean(error && !info && error.status >= 500);
  const reason = setupReason(installed && !missing, enabled, info, unreachable);

  if (reason) return <NotSetUp reason={reason} isAdmin={isAdmin} detail={info?.detail} onRetry={loaded.reload} />;
  if (error && !info) {
    return (
      <section className="page erp-page">
        <PageHeader title="ERP" />
        {error.status === 403 ? (
          <EmptyState icon="lock" title="You have no ERP role yet" body="Ask an admin to give you a Purchase, Accounts or Approver role in Access." />
        ) : (
          <div className="erp-card erp-error" role="alert">
            <span>ERP could not be loaded. {errorText(error)}</span>
            <Button size="sm" onClick={loaded.reload}>
              Try again
            </Button>
          </div>
        )}
      </section>
    );
  }
  if (!info) {
    return (
      <section className="page erp-page" aria-busy="true">
        <PageHeader title="ERP" />
        <div className="erp-card erp-skeleton" aria-label="Loading ERP">
          <Skeleton height={28} />
          <Skeleton height={28} />
          <Skeleton height={28} />
        </div>
      </section>
    );
  }
  return <Workspace info={info} onChanged={loaded.reload} />;
}
