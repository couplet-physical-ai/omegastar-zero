// The editor's own actions in the frame's toolbar: groups side by side and a choice list for an action with a menu.
// Whatever does not fit in one row goes under More (on phones every `secondary` action is there too), so the bar
// never scrolls sideways.
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { cx, Icon, IconButton, Menu, type MenuEntry } from "../../../../ui";
import type { ToolbarAction } from "./types";

/** The More button's room, kept free while anything overflows. */
const MORE_PX = 36;

/** What a choice list says on its button: the chosen choice's words, else the action's. */
const menuLabel = (action: ToolbarAction): string => action.menu?.find((choice) => choice.active)?.label ?? action.label;

function choices(action: ToolbarAction): MenuEntry[] {
  return (action.menu ?? []).map((choice) => ({
    label: choice.label,
    icon: choice.active ? "check" : choice.icon,
    onSelect: () => choice.run?.(),
  }));
}

/** One action as people see it in the bar. `inert`: the measuring copy. */
function Tool({ action, inert = false }: { action: ToolbarAction; inert?: boolean }) {
  const common = { tabIndex: inert ? -1 : undefined, disabled: action.disabled, "aria-pressed": action.menu ? undefined : action.active || undefined };
  if (action.menu?.length) {
    const trigger = (props: Record<string, unknown>) => (
      <button type="button" className={cx("ui-btn ui-btn--ghost ui-btn--sm dfr-tool dfr-tool--menu", action.active && "dfr-tool--on")} title={action.label} aria-label={`${action.label}: ${menuLabel(action)}`} {...common} {...props}>
        {action.icon ? <Icon name={action.icon} size={14} /> : <span className="dfr-tool__text">{menuLabel(action)}</span>}
        <Icon name="chevronDown" size={12} />
      </button>
    );
    if (inert) return trigger({});
    return <Menu placement="down-start" items={choices(action)} renderTrigger={(props) => trigger(props)} />;
  }
  if (action.icon) {
    return <IconButton icon={action.icon} label={action.label} size="sm" className={cx("dfr-tool", action.active && "dfr-tool--on")} onClick={inert ? undefined : () => action.run?.()} {...common} />;
  }
  return (
    <button type="button" className={cx("ui-btn ui-btn--ghost ui-btn--sm dfr-tool", action.active && "dfr-tool--on")} onClick={inert ? undefined : () => action.run?.()} {...common}>
      <span className="dfr-tool__text">{action.label}</span>
    </button>
  );
}

/** The More list: each action, a choice list as its name and then its choices. */
function moreEntries(actions: readonly ToolbarAction[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  let group: string | undefined;
  actions.forEach((action, index) => {
    if (index > 0 && action.group !== group) out.push({ kind: "separator" });
    group = action.group;
    if (action.menu?.length) {
      out.push({ kind: "label", label: action.label }, ...choices(action));
      return;
    }
    if (action.disabled) return;
    out.push({ label: action.active ? `${action.label} (on)` : action.label, icon: action.icon, onSelect: () => action.run?.() });
  });
  while (out[0]?.kind === "separator") out.shift();
  while (out.at(-1)?.kind === "separator") out.pop();
  return out;
}

/** Puts a separator between groups. */
function withGroups(actions: readonly ToolbarAction[], render: (action: ToolbarAction) => ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  actions.forEach((action, index) => {
    if (index > 0 && action.group !== actions[index - 1]?.group) out.push(<span key={`sep-${action.id}`} className="dfr-tools__sep" aria-hidden="true" />);
    out.push(render(action));
  });
  return out;
}

/** How many of the measured tools fit in `width`: all of them, or as many as leave room for More. `more`: More shows
 *  anyway (a phone's secondary tools), so its room is kept even when every tool fits. */
export function fitCount(widths: readonly number[], width: number, gap = 2, more = false): number {
  const total = widths.reduce((sum, one, index) => sum + one + (index ? gap : 0), 0);
  if (total <= width - (more ? MORE_PX : 0)) return widths.length;
  let used = 0;
  for (let index = 0; index < widths.length; index += 1) {
    used += (widths[index] ?? 0) + (index ? gap : 0);
    if (used > width - MORE_PX) return index;
  }
  return widths.length;
}

/** One child of the measuring copy: where it starts in the copy, its width, and whether it is a group separator. */
export interface Measured {
  left: number;
  width: number;
  sep: boolean;
}

/**
 * Each tool's share of the row, measured from where the tools sit in the measuring copy. It is its own width plus
 * the gap and any separator before it, margins included. A sum of widths misses a separator's margins, which let
 * the last tools run under the faces beside the bar. `fitCount` adds these back up to the row's true length.
 */
export function toolWidths(children: readonly Measured[], gap = 2): number[] {
  const widths: number[] = [];
  let end = children[0]?.left ?? 0;
  for (const child of children) {
    if (child.sep) continue;
    const right = child.left + child.width;
    widths.push(right - end - (widths.length ? gap : 0));
    end = right;
  }
  return widths;
}

export function EditorTools({ actions, compact, label }: { actions: readonly ToolbarAction[]; compact: boolean; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const inline = compact ? actions.filter((action) => !action.secondary) : actions;
  /** Some tools are under More whatever the width. */
  const hidden = inline.length < actions.length;
  const [fit, setFit] = useState(inline.length);
  const signature = inline.map((action) => `${action.id}:${action.group ?? ""}:${action.menu ? menuLabel(action) : ""}`).join("|");

  useLayoutEffect(() => {
    const element = box.current;
    const ruler = measure.current;
    if (!element || !ruler) return undefined;
    const count = () => {
      // Each tool and the separator before it count together, so a group's separator goes with its first tool.
      // Fractional pixels: rounded widths add up to a row a few pixels longer than they say.
      const children = (Array.from(ruler.children) as HTMLElement[]).map((child) => {
        const rect = child.getBoundingClientRect();
        return { left: rect.left, width: rect.width, sep: child.classList.contains("dfr-tools__sep") };
      });
      setFit(fitCount(toolWidths(children), Math.floor(element.getBoundingClientRect().width), 2, hidden));
    };
    count();
    if (typeof ResizeObserver === "undefined") return undefined;
    // The room the bar leaves (faces coming and going, the window) and the tools' own size (a label, a late font).
    const observer = new ResizeObserver(count);
    observer.observe(element);
    observer.observe(ruler);
    return () => observer.disconnect();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the tools' signature: measure again when they change
  }, [signature, hidden]);

  const shown = inline.slice(0, Math.min(fit, inline.length));
  const shownIds = new Set(shown.map((action) => action.id));
  const rest = actions.filter((action) => !shownIds.has(action.id));
  const more = moreEntries(rest);
  return (
    <div className="dfr-tools" ref={box} role="toolbar" aria-label={label}>
      <div className="dfr-tools__row">
        {withGroups(shown, (action) => (
          <Tool key={action.id} action={action} />
        ))}
        {more.length ? <Menu placement="down-end" items={more} renderTrigger={(props) => <IconButton {...props} icon="more" size="sm" label="More tools" className="dfr-tool" />} /> : null}
      </div>
      <div className="dfr-tools__ruler" ref={measure} aria-hidden="true">
        {withGroups(inline, (action) => (
          <Tool key={action.id} action={action} inert />
        ))}
      </div>
    </div>
  );
}
