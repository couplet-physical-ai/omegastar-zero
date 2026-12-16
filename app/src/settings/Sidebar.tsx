import { type DragEvent, useMemo, useState } from "react";

import { api } from "../api/client";
import { modules as registry } from "../modules/registry";
import { BUILT_IN_LAYOUT, moduleIcon, navEntries } from "../shell/nav";
import { useSession } from "../shell/session";
import {
  DEFAULT_PATH,
  type Draft,
  draftFor,
  type EffectiveSidebar,
  type ListName,
  moveBy,
  PERSONAL_PATH,
  phoneTabs,
  placeBefore,
  reloadSidebar,
  type SavedSidebar,
  sameDraft,
  SIDEBAR_PATH,
  togglePinned,
} from "../shell/sidebar";
import { useLoad } from "../shell/useLoad";
import { Button, cx, EmptyState, GroupHeader, Icon, IconButton, Spinner, useToast } from "../ui";
import "./sidebar.css";

/** `personal` edits the signed-in person's own sidebar, `default` the server's default (admins). */
export type SidebarScope = "personal" | "default";

const reason = (failure: unknown): string => (failure instanceof Error ? failure.message : "");

const LIST_LABEL: Record<ListName, string> = { pinned: "Pinned", more: "Under More" };

/** After a keyboard move the row may sit in another list; focus its same control again, or its pin button. */
function focusLater(id: string, action: string) {
  requestAnimationFrame(() => {
    const row = document.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(id)}"]`);
    const wanted = row?.querySelector<HTMLButtonElement>(`[data-action="${action}"]:not(:disabled)`);
    (wanted ?? row?.querySelector<HTMLButtonElement>('[data-action="toggle"]'))?.focus();
  });
}

interface EditorProps {
  draft: Draft;
  name: (id: string) => string;
  onChange: (next: Draft, said: string) => void;
}

function Lists({ draft, name, onChange }: EditorProps) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const position = (next: Draft, id: string) => {
    const list: ListName = next.pinned.includes(id) ? "pinned" : "more";
    return `${name(id)}, ${next[list].indexOf(id) + 1} of ${next[list].length} in ${LIST_LABEL[list]}`;
  };
  const act = (next: Draft, id: string, action: string) => {
    onChange(next, position(next, id));
    focusLater(id, action);
  };
  const drop = (event: DragEvent, list: ListName, before: string | null) => {
    event.preventDefault();
    event.stopPropagation();
    const moved = event.dataTransfer.getData("text/plain") || dragging;
    setDragging(null);
    setOver(null);
    if (!moved) return;
    const next = placeBefore(draft, moved, list, before);
    onChange(next, position(next, moved));
  };
  const allow = (event: DragEvent, target: string) => {
    if (!dragging) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (over !== target) setOver(target);
  };
  const column = (list: ListName) => {
    const ids = draft[list];
    return (
      <section className="settings__group sidebar-edit__group" key={list}>
        <GroupHeader label={LIST_LABEL[list]} count={ids.length} />
        <ul
          className={cx("ui-list sidebar-edit__list", over === `list:${list}` && "is-over")}
          aria-label={LIST_LABEL[list]}
          onDragOver={(event) => allow(event, `list:${list}`)}
          onDrop={(event) => drop(event, list, null)}
        >
          {ids.map((id, index) => (
            <li
              key={id}
              data-sidebar-row={id}
              className={cx("ui-list-item sidebar-edit__row", dragging === id && "is-dragging", over === id && "is-over")}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData("text/plain", id);
                event.dataTransfer.effectAllowed = "move";
                setDragging(id);
              }}
              onDragEnd={() => {
                setDragging(null);
                setOver(null);
              }}
              onDragOver={(event) => allow(event, id)}
              onDrop={(event) => drop(event, list, id)}
            >
              <span className="sidebar-edit__grip" aria-hidden="true" title="Drag to move">
                <Icon name="grip" />
              </span>
              <span className="settings__module-icon">
                <Icon name={moduleIcon(id)} size={15} />
              </span>
              <div className="ui-list-item__main">
                <div className="ui-list-item__title">{name(id)}</div>
              </div>
              <span className="sidebar-edit__actions">
                <IconButton icon="arrowUp" label={`Move ${name(id)} up`} size="sm" data-action="up" disabled={index === 0} onClick={() => act(moveBy(draft, id, -1), id, "up")} />
                <IconButton
                  icon="arrowDown"
                  label={`Move ${name(id)} down`}
                  size="sm"
                  data-action="down"
                  disabled={index === ids.length - 1}
                  onClick={() => act(moveBy(draft, id, 1), id, "down")}
                />
                <Button size="sm" data-action="toggle" onClick={() => act(togglePinned(draft, id), id, "toggle")}>
                  {list === "pinned" ? "Move to More" : "Pin"}
                  <span className="ui-visually-hidden"> {name(id)}</span>
                </Button>
              </span>
            </li>
          ))}
          {ids.length === 0 ? (
            <li className="sidebar-edit__empty">{list === "pinned" ? "Nothing pinned: every page opens from More." : "Nothing under More."}</li>
          ) : null}
        </ul>
      </section>
    );
  };
  return (
    <div className="sidebar-edit__lists">
      {column("pinned")}
      {column("more")}
    </div>
  );
}

/** The sidebar and the phone's tab bar as the draft lays them out, with More open. */
function Preview({ draft, name }: { draft: Draft; name: (id: string) => string }) {
  const phone = phoneTabs(draft.pinned, draft.more);
  const row = (id: string) => (
    <li key={id} className="sidebar-preview__link">
      <Icon name={moduleIcon(id)} />
      <span>{name(id)}</span>
    </li>
  );
  return (
    <aside className="sidebar-preview" aria-label="Preview">
      <div className="sidebar-preview__title">Preview</div>
      <div className="sidebar-preview__desk">
        <ul className="sidebar-preview__list" aria-label="Sidebar, pinned">
          {draft.pinned.map(row)}
        </ul>
        <div className="sidebar-preview__link sidebar-preview__more">
          <Icon name="menu" />
          <span>More</span>
          <Icon name="chevronDown" size={14} />
        </div>
        <ul className="sidebar-preview__list sidebar-preview__nested" aria-label="Sidebar, under More">
          {draft.more.map(row)}
          <li className="sidebar-preview__link sidebar-preview__settings">
            <Icon name="settings" />
            <span>Settings</span>
          </li>
        </ul>
      </div>
      <div className="sidebar-preview__title">Phone</div>
      <ul className="sidebar-preview__phone" aria-label="Phone tab bar">
        {phone.bar.map((id) => (
          <li key={id}>
            <Icon name={moduleIcon(id)} />
            <span>{name(id)}</span>
          </li>
        ))}
        <li>
          <Icon name="menu" />
          <span>More</span>
        </li>
      </ul>
    </aside>
  );
}

/** One screen for a sidebar layout: two lists to arrange, a live preview, Save and Reset. */
export function SidebarSettings({ scope }: { scope: SidebarScope }) {
  const { modules, isAdmin } = useSession();
  const toast = useToast();
  const entries = useMemo(() => navEntries(registry, modules, isAdmin ? "admin" : "member"), [modules, isAdmin]);
  const loaded = useLoad<EffectiveSidebar | SavedSidebar>(
    () => (scope === "personal" ? api.get<EffectiveSidebar>(SIDEBAR_PATH) : api.get<SavedSidebar>(DEFAULT_PATH)),
    scope,
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [said, setSaid] = useState("");
  const [busy, setBusy] = useState(false);
  if (!modules || (loaded.loading && !loaded.data)) {
    return <EmptyState icon="menu" title="Loading the sidebar" body={<Spinner />} />;
  }
  if (!loaded.data) {
    return <EmptyState icon="menu" title="The sidebar did not load" body={loaded.error?.message} action={<Button onClick={loaded.reload}>Retry</Button>} />;
  }
  const data = loaded.data;
  const base = draftFor(entries, data);
  const shown = draft ?? base;
  const dirty = !sameDraft(shown, base);
  const names = new Map(entries.map((entry) => [entry.id, entry.name]));
  const name = (id: string) => names.get(id) ?? id;
  const own = "source" in data && data.source === "personal";
  const builtIn = draftFor(entries, BUILT_IN_LAYOUT);

  const run = async (work: () => Promise<void>, failed: string) => {
    setBusy(true);
    try {
      await work();
    } catch (failure) {
      toast({ message: failed, hint: reason(failure), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      await api.put(scope === "personal" ? PERSONAL_PATH : DEFAULT_PATH, shown);
      loaded.reload();
      await reloadSidebar();
      toast({ message: scope === "personal" ? "Your sidebar is saved" : "The default sidebar is saved", tone: "ok" });
    }, "Could not save the sidebar");
  const reset = () => {
    if (scope === "default") {
      setDraft(builtIn);
      setSaid("Back to Tasks, Chat and Docs pinned; save to apply");
      return Promise.resolve();
    }
    if (!own) {
      setDraft(null);
      return Promise.resolve();
    }
    return run(async () => {
      await api.del(PERSONAL_PATH);
      const fallback = await api.get<EffectiveSidebar>(SIDEBAR_PATH);
      setDraft(draftFor(entries, fallback));
      loaded.reload();
      await reloadSidebar();
      toast({ message: "Your sidebar follows the default again", tone: "ok" });
    }, "Could not reset the sidebar");
  };
  const resetOff = scope === "default" ? sameDraft(shown, builtIn) : !own && !dirty;
  const note =
    scope === "personal"
      ? own
        ? "This is your own sidebar. It always beats the server default; a module added later goes where the default puts it."
        : "You follow the server default. What you save here is yours alone, on every device you sign in on."
      : `The sidebar for everyone who has not arranged their own; they can under Settings → Sidebar.${"saved" in data && !data.saved ? " Nobody has saved one yet, so Tasks, Chat and Docs are pinned." : ""}`;
  return (
    <div className="sidebar-edit">
      <div className="sidebar-edit__main">
        <p className="settings__note">{note} Drag a module, or use its arrows and its Pin or Move to More button.</p>
        <Lists
          draft={shown}
          name={name}
          onChange={(next, message) => {
            setDraft(next);
            setSaid(message);
          }}
        />
        <div className="sidebar-edit__bar">
          <Button variant="primary" busy={busy} disabled={!dirty} onClick={() => void save()}>
            Save
          </Button>
          <Button disabled={busy || resetOff} onClick={() => void reset()}>
            {scope === "default" ? "Reset to built-in" : "Reset to default"}
          </Button>
          {dirty ? <span className="sidebar-edit__unsaved">Unsaved changes</span> : null}
        </div>
        <p className="ui-visually-hidden" aria-live="polite">
          {said}
        </p>
      </div>
      <Preview draft={shown} name={name} />
    </div>
  );
}
