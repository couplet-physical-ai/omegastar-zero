// Dev/test helper: a realistic document of about `kb` kilobytes of text (headings, lists, tables, code).
import { newBlockId } from "../../schema/spec";
import type { DocJSON, NodeJSON } from "../../schema/types";

const WORDS = "thermal storage block site commissioning inverter controller setpoint telemetry battery module sand heat exchanger turbine schedule dispatch forecast grid tariff maintenance procedure checklist operator alarm acknowledge isolation breaker contactor ramp".split(" ");

function sentence(seed: number, len: number): string {
  const out: string[] = [];
  for (let i = 0; i < len; i += 1) out.push(WORDS[(seed * 7 + i * 13) % WORDS.length]!);
  const s = out.join(" ");
  return `${s[0]!.toUpperCase()}${s.slice(1)}.`;
}

const p = (text: string): NodeJSON => ({ type: "paragraph", attrs: { blockId: newBlockId() }, content: [{ type: "text", text }] });

export function bigDoc(kb: number, blocks = Infinity): DocJSON {
  const content: NodeJSON[] = [];
  let size = 0;
  let i = 0;
  while (size < kb * 1024 && content.length < blocks) {
    if (i % 12 === 0) content.push({ type: "heading", attrs: { blockId: newBlockId(), level: 2 }, content: [{ type: "text", text: `Section ${i / 12 + 1}` }] });
    const text = `${sentence(i, 18)} ${sentence(i + 1, 22)} ${sentence(i + 2, 14)}`;
    if (i % 9 === 4) {
      content.push({
        type: "bulletList",
        attrs: { blockId: newBlockId() },
        content: [1, 2, 3].map((k) => ({ type: "listItem", attrs: { blockId: newBlockId() }, content: [p(sentence(i + k, 10))] })),
      });
    } else content.push(p(text));
    size += text.length;
    i += 1;
  }
  return { type: "doc", content };
}
