import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { useRefresh } from "../../mobile/pull";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, Select, useToast } from "../../ui";
import { ALL_PAGES, ALL_PAGE_SIZE, STAGES, STAGE_LABEL, crm, errorText, money, type Deal, type Stage } from "./api";
import { useUnavailable } from "./health";
import { CreateDialog, LoadError, LoadingRows, OwnerFilter, OwnerName, RecordSheet, useCanWrite } from "./record";

function DealCard({ deal, company, canWrite, onOpen, onMove }: { deal: Deal; company: string; canWrite: boolean; onOpen: () => void; onMove: (stage: Stage) => void }) {
  return (
    <li className="crm-card">
      <button type="button" className="crm-card__open" onClick={onOpen}>
        <span className="crm-card__name">{deal.name || "Unnamed deal"}</span>
        {company ? <span className="crm-card__meta">{company}</span> : null}
        {deal.amount !== null ? <span className="crm-card__amount">{money(deal.amount, deal.currency)}</span> : null}
        <OwnerName id={deal.owner_id} />
      </button>
      {canWrite ? (
        <Select className="crm-card__stage" aria-label={`Stage of ${deal.name || "deal"}`} value={deal.stage} options={STAGES} onChange={(v) => onMove(v as Stage)} />
      ) : (
        <span className="crm-card__meta">{STAGE_LABEL[deal.stage] ?? deal.stage}</span>
      )}
    </li>
  );
}

interface Deals {
  items: Deal[];
  /** True until every page is in (the first page paints the board; the rest follow). */
  loading: boolean;
  capped: boolean;
  error: ApiError | null;
  /** Counts finished reads, so a screen can drop what it showed on top of older data. */
  version: number;
  reload: () => void;
}

/**
 * Every deal, page by page: the board paints after the first page and fills in as the rest arrive.
 * A reload keeps the board as it is and swaps in the new deals once all pages are read.
 * With `owner` set, only that person's deals are read (owner_id=).
 */
function useDeals(owner: string): Deals {
  const [state, setState] = useState<{ items: Deal[]; loading: boolean; capped: boolean; error: ApiError | null; version: number }>({
    items: [],
    loading: true,
    capped: false,
    error: null,
    version: 0,
  });
  const [round, setRound] = useState(0);
  const shown = useRef(false);
  const run = useCallback((_round: number, ownerId: string) => {
    let live = true;
    crm
      .readAll(
        "deals",
        (items) => {
          if (live && !shown.current) setState((old) => ({ ...old, items, loading: true, error: null }));
        },
        () => live,
        { owner_id: ownerId || undefined },
      )
      .then(
        ({ items, capped }) => {
          if (!live) return;
          shown.current = true;
          setState((old) => ({ items, loading: false, capped, error: null, version: old.version + 1 }));
        },
        (error: unknown) => {
          if (!live) return;
          const e = error instanceof ApiError ? error : new ApiError(0, "client_error", error instanceof Error ? error.message : String(error));
          setState((old) => ({ ...old, loading: false, error: e }));
        },
      );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => run(round, owner), [run, round, owner]);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  useRefresh(reload);
  return { ...state, reload };
}

export function DealBoard() {
  const toast = useToast();
  const canWrite = useCanWrite();
  const [owner, setOwner] = useState("");
  const page = useDeals(owner);
  // The cards name their company; the companies are read beside the deals.
  const companies = useLoad(() => crm.listAll("companies"), "deal-companies");
  // Stages picked on cards, shown at once and kept only until the board reads the deals again.
  const [moved, setMoved] = useState<{ base: unknown; stages: Record<string, Stage> }>({ base: null, stages: {} });
  const waitForStatus = useUnavailable(page.error);
  const [shown, setShown] = useState<Stage>("new");
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<Deal | null>(null);
  const companyName = new Map((companies.data ?? []).map((c) => [c.id, c.name]));
  const reload = () => {
    page.reload();
    companies.reload();
  };
  const hasData = page.items.length > 0 || page.version > 0;

  async function move(deal: Deal, stage: Stage, undo = false) {
    if (stage === deal.stage) return;
    const from = deal.stage;
    const base = page.version;
    setMoved((m) => ({ base, stages: { ...(m.base === base ? m.stages : {}), [deal.id]: stage } }));
    try {
      await crm.update("deals", deal.id, { stage });
      page.reload();
      if (!undo) {
        toast({
          message: `Moved to ${STAGE_LABEL[stage] ?? stage}`,
          action: { label: "Undo", onClick: () => void move({ ...deal, stage }, from, true) },
        });
      }
    } catch (e) {
      setMoved((m) => {
        const { [deal.id]: _gone, ...rest } = m.stages;
        return { base: m.base, stages: rest };
      });
      toast({ message: "The deal did not move", hint: errorText(e), tone: "error" });
    }
  }

  if ((page.loading && !hasData) || (page.error && waitForStatus)) return <LoadingRows label="Loading deals" rows={5} height={56} />;
  if (page.error && !hasData) return <LoadError error={page.error} onRetry={page.reload} />;
  const picked = moved.base === page.version ? moved.stages : {};
  const deals = page.items.map((d) => (picked[d.id] ? { ...d, stage: picked[d.id] as Stage } : d));

  return (
    <div className="crm-page">
      <div className="crm-toolbar">
        <label className="crm-stage-pick">
          <span className="ui-visually-hidden">Stage to show</span>
          <Select
            aria-label="Stage to show"
            value={shown}
            options={STAGES.map((s) => ({ value: s.value, label: `${s.label} (${deals.filter((d) => d.stage === s.value).length})` }))}
            onChange={(v) => setShown(v as Stage)}
          />
        </label>
        <OwnerFilter value={owner} onChange={setOwner} />
        {canWrite ? (
          <Button variant="primary" onClick={() => setAdding(true)}>
            Add deal
          </Button>
        ) : null}
      </div>
      {deals.length === 0 && owner ? (
        <EmptyState title="No deals with this owner" body="Pick another owner or clear the filter." />
      ) : deals.length === 0 ? (
        <EmptyState
          title="No deals yet"
          body={canWrite ? "Add one to start." : "Deals show here once someone adds them."}
          action={canWrite ? <Button onClick={() => setAdding(true)}>Add deal</Button> : undefined}
        />
      ) : (
        <div className="crm-board" aria-label="Deals by stage">
          {STAGES.map((s) => {
            const inStage = deals.filter((d) => d.stage === s.value);
            return (
              <section key={s.value} className={`crm-column${s.value === shown ? "" : " crm-column--other"}`} aria-label={s.label} data-stage={s.value}>
                <div className="crm-column__head">
                  <h3 className="crm-column__title">{s.label}</h3>
                  <span className="crm-column__count">{inStage.length}</span>
                </div>
                {inStage.length === 0 ? (
                  <p className="crm-column__empty">No deals in {STAGE_LABEL[s.value]}.</p>
                ) : (
                  <ul className="crm-column__list">
                    {inStage.map((d) => (
                      <DealCard key={d.id} deal={d} company={companyName.get(d.company_id ?? "") ?? ""} canWrite={canWrite} onOpen={() => setOpen(d)} onMove={(stage) => void move(d, stage)} />
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
      {page.loading && hasData ? <p className="crm-muted">Loading more deals…</p> : null}
      {page.capped ? <p className="crm-muted">Showing the first {ALL_PAGES * ALL_PAGE_SIZE} deals.</p> : null}
      {adding ? (
        <CreateDialog
          kind="deals"
          onClose={() => setAdding(false)}
          onSaved={(r) => {
            setAdding(false);
            reload();
            setOpen(r as Deal);
          }}
        />
      ) : null}
      {open ? <RecordSheet key={open.id} kind="deals" record={open} onClose={() => setOpen(null)} onChanged={reload} /> : null}
    </div>
  );
}
