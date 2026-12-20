import { type DragEvent, useMemo, useState } from "react";

import { api } from "../api/client";
import { modules as registry } from "../modules/registry";
import { usePlatform, usePlatformNav } from "../platform";
import { BUILT_IN_LAYOUT, moduleIcon, navEntries, navGroups, type NavItem, spaceIcon } from "../shell/nav";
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
import { Button, cx, EmptyState, formKey, FormStatus, GroupHeader, Icon, IconButton, type IconName, Spinner, SubmitButton, useForm, useToast } from "../ui";
import "./sidebar.css";

/** `personal` edits the signed-in person's own sidebar, `default` the server's default (admins). */
export type SidebarScope = "personal" | "default";

const LIST_LABEL: Record<ListName, string> = { pinned: "Pinned", more: "Under More" };

/** After a keyboard move the row may sit in another list; focus its same control again, or its pin button. */
function focusLater(id: string, action: string) {
  requestAnimationFrame(() => {
    const row = document.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(id)}"]`);
    const wanted = row?.querySelector<HTMLButtonElement>(`[data-action="${action}"]:not(:disabled)`);
    (wanted ?? row?.querySelector<HTMLButtonElement>('[data-action="toggle"]'))?.focus();
  });
}

/** How the editor shows an id: its name, its icon, and whether it is a group. */
interface Names {
  name: (id: string) => string;
  icon: (id: string) => IconName;
  group: (id: string) => boolean;
}

interface EditorProps extends Names {
  draft: Draft;
  onChange: (next: Draft, said: string) => void;
}

function Lists({ draft, name, icon, group, onChange }: EditorProps) {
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
                <Icon name={icon(id)} size={15} />
              </span>
              <div className="ui-list-item__main">
                <div className="ui-list-item__title">{name(id)}</div>
                {group(id) ? <div className="ui-list-item__meta">Group</div> : null}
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

/** The sidebar and the phone's tab bar as the draft lays them out, with More open and the groups closed. */
function Preview({ draft, name, icon, group }: Names & { draft: Draft }) {
  const phone = phoneTabs(draft.pinned, draft.more, (id) => !group(id));
  const row = (id: string) => (
    <li key={id} className={cx("sidebar-preview__link", group(id) && "sidebar-preview__group")}>
      <Icon name={icon(id)} />
      <span>{name(id)}</span>
      {group(id) ? <Icon name="chevronRight" size={14} /> : null}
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
            <Icon name={icon(id)} />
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
  const platform = usePlatform();
  const spaces = usePlatformNav();
  const entries = useMemo<NavItem[]>(() => {
    const pages = navEntries(registry, modules, isAdmin ? "admin" : "member");
    return [...pages, ...navGroups(spaces, pages).groups];
  }, [modules, isAdmin, spaces]);
  const loaded = useLoad<EffectiveSidebar | SavedSidebar>(
    () => (scope === "personal" ? api.get<EffectiveSidebar>(SIDEBAR_PATH) : api.get<SavedSidebar>(DEFAULT_PATH)),
    scope,
  );
  // The groups come with the platform layout; until it answers (or fails) the lists would miss them.
  const platformLoading = platform.status === "idle" || platform.status === "loading";
  if (!modules || platformLoading || (loaded.loading && !loaded.data)) {
    return <EmptyState icon="menu" title="Loading the sidebar" body={<Spinner />} />;
  }
  if (!loaded.data) {
    return <EmptyState icon="menu" title="The sidebar did not load" body={loaded.error?.message} action={<Button onClick={loaded.reload}>Retry</Button>} />;
  }
  const base = draftFor(entries, loaded.data);
  // A saved layout that comes back from the server starts the editor again from it.
  return <SidebarEditor key={JSON.stringify(base)} scope={scope} entries={entries} data={loaded.data} base={base} reload={loaded.reload} />;
}

interface SidebarEditorProps {
  scope: SidebarScope;
  entries: NavItem[];
  data: EffectiveSidebar | SavedSidebar;
  base: Draft;
  reload: () => void;
}

function SidebarEditor({ scope, entries, data, base, reload }: SidebarEditorProps) {
  const toast = useToast();
  const [said, setSaid] = useState("");
  const [resetting, setResetting] = useState(false);
  const form = useForm({
    formKey: formKey("settings", "sidebar", scope),
    initial: base,
    onSubmit: async (values: Draft) => {
      await api.put(scope === "personal" ? PERSONAL_PATH : DEFAULT_PATH, draftFor(entries, values));
      await reloadSidebar();
    },
    onSuccess: () => {
      toast({ message: scope === "personal" ? "Your sidebar is saved" : "The default sidebar is saved", tone: "ok" });
      reload();
    },
  });
  const shown = draftFor(entries, form.values);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const name = (id: string) => byId.get(id)?.name ?? id;
  const icon = (id: string): IconName => {
    const entry = byId.get(id);
    return entry && "space" in entry ? spaceIcon(entry.space.icon) : moduleIcon(id);
  };
  const group = (id: string) => {
    const entry = byId.get(id);
    return entry !== undefined && "space" in entry;
  };
  const own = "source" in data && data.source === "personal";
  const builtIn = draftFor(entries, BUILT_IN_LAYOUT);

  const reset = async () => {
    if (scope === "default") {
      form.patch(builtIn);
      setSaid("Back to Tasks, Chat and Docs pinned; save to apply");
      return;
    }
    if (!own) {
      form.discard();
      return;
    }
    setResetting(true);
    try {
      await api.del(PERSONAL_PATH);
      const fallback = await api.get<EffectiveSidebar>(SIDEBAR_PATH);
      form.reset(draftFor(entries, fallback));
      await reloadSidebar();
      toast({ message: "Your sidebar follows the default again", tone: "ok" });
      reload();
    } catch (failure) {
      form.fail(failure);
    } finally {
      setResetting(false);
    }
  };
  const resetOff = scope === "default" ? sameDraft(shown, builtIn) : !own && !form.dirty;
  const note =
    scope === "personal"
      ? own
        ? "This is your own sidebar. It always beats the server default; a module added later goes where the default puts it."
        : "You follow the server default. What you save here is yours alone, on every device you sign in on."
      : `The sidebar for everyone who has not arranged their own; they can under Settings → Sidebar.${"saved" in data && !data.saved ? " Nobody has saved one yet, so Tasks, Chat and Docs are pinned." : ""}`;
  return (
    <div className="sidebar-edit">
      <form {...form.formProps} className="sidebar-edit__main" aria-label={scope === "personal" ? "Your sidebar" : "Default sidebar"}>
        <FormStatus form={form} summary="never" />
        <p className="settings__note">{note} Drag a module or group, or use its arrows and its Pin or Move to More button.</p>
        <Lists
          draft={shown}
          name={name}
          icon={icon}
          group={group}
          onChange={(next, message) => {
            form.patch(next);
            setSaid(message);
          }}
        />
        <div className="sidebar-edit__bar">
          <SubmitButton form={form} busy={resetting} disabled={!form.dirty}>
            Save
          </SubmitButton>
          <Button disabled={form.submitting || resetting || resetOff} onClick={() => void reset()}>
            {scope === "default" ? "Reset to built-in" : "Reset to default"}
          </Button>
          {form.dirty ? <span className="sidebar-edit__unsaved">Unsaved changes</span> : null}
        </div>
        <p className="ui-visually-hidden" aria-live="polite">
          {said}
        </p>
      </form>
      <Preview draft={shown} name={name} icon={icon} group={group} />
    </div>
  );
}
