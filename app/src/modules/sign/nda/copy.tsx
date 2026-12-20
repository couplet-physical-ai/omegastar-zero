import { Suspense, lazy, useState } from "react";

import { useLoad } from "../../../shell/useLoad";
import { Button, Dialog, Skeleton } from "../../../ui";
import { formatDateTime } from "../format";
import { KeyValues, Section } from "../parts";
import { ndaApi } from "./api";
import { KIND_NAME } from "./types";

const NdaEditor = lazy(() => import("./editor"));

/** On a document sent as an NDA: the copy OMZ kept of what was sent, which later edits never change. */
export function NdaCopy({ id }: { id: string }) {
  const loaded = useLoad(() => ndaApi.sent(id), `nda-sent:${id}`);
  const [open, setOpen] = useState(false);
  const copy = loaded.data;
  if (!copy) return null;
  const origin = copy.starter ? (copy.modified ? "Starter, edited" : "Starter") : "Own wording";
  return (
    <Section
      id="sign-nda-copy"
      title={`Sent as ${KIND_NAME[copy.kind]}`}
      actions={
        <Button size="sm" onClick={() => setOpen(true)}>
          Wording as sent
        </Button>
      }
    >
      <KeyValues
        rows={[
          ["Counterparty", `${copy.values.counterparty_name}, ${copy.values.counterparty_company}`],
          ["Effective date", copy.values.effective_date],
          ["Our company", copy.values.our_company],
          ["Wording", `${origin}, version ${copy.version}`],
          ["Sent", formatDateTime(copy.sent_at)],
        ]}
      />
      {open ? (
        <Dialog open wide onClose={() => setOpen(false)} title={`${copy.title}, as sent`} footer={<Button onClick={() => setOpen(false)}>Close</Button>}>
          <Suspense fallback={<Skeleton height="20rem" />}>
            <NdaEditor html={copy.html} label="Wording as sent" readOnly values={copy.values} onChange={() => undefined} />
          </Suspense>
        </Dialog>
      ) : null}
    </Section>
  );
}
