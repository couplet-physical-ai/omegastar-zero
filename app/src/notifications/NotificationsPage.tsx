import "./notifications.css";

import { useEffect, useState } from "react";

import { useRefresh } from "../mobile/pull";
import { useRouter } from "../shell/router";
import { Avatar, Button, Chip, Count, EmptyState, GroupHeader, Icon, PageHeader, Spinner, useToast } from "../ui";
import { openPath } from "./actions";
import { type InboxItem, photoPath } from "./api";
import { useNotifyEnabled } from "./Bell";
import { groupByDay, kindIcon, shownBody, shownSubtitle, timeAgo } from "./format";
import { PushSwitch } from "./PushSwitch";
import { notifyStore } from "./runtime";
import { useInbox } from "./store";

type Filter = "all" | "unread";

/** The current time, moved on every minute so ages like "5m" stay true while the page is open. */
function useMinute(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function Row({ item, now, onOpen }: { item: InboxItem; now: Date; onOpen: (item: InboxItem) => void }) {
  const unread = !item.read_at;
  return (
    <li>
      <button type="button" className={unread ? "notify-row notify-row--unread" : "notify-row"} onClick={() => onOpen(item)}>
        <span className="notify-row__dot" aria-label={unread ? "Unread" : undefined} />
        <span className="notify-row__lead">
          {item.actor ? (
            <Avatar name={item.actor.name || item.actor.email} src={photoPath(item.actor.id)} size={24} />
          ) : (
            <span className="notify-row__icon">
              <Icon name={kindIcon(item.kind)} size={14} />
            </span>
          )}
        </span>
        <span className="notify-row__text">
          <span className="notify-row__title">
            {item.title}
            {shownSubtitle(item) ? <span className="notify-row__subtitle">{shownSubtitle(item)}</span> : null}
          </span>
          {shownBody(item) ? <span className="notify-row__body">{shownBody(item)}</span> : null}
        </span>
        <time className="notify-row__time" dateTime={item.created_at}>
          {timeAgo(item.created_at, now)}
        </time>
      </button>
    </li>
  );
}

/** The inbox: newest first, unread marked with a dot, live from the server's event stream. */
export default function NotificationsPage() {
  const enabled = useNotifyEnabled();
  const store = notifyStore();
  const state = useInbox(store);
  const { navigate } = useRouter();
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>("all");
  const now = useMinute();
  useRefresh(() => store.refresh());
  if (!enabled) {
    return (
      <section className="page">
        <PageHeader title="Notifications" />
        <EmptyState icon="bell" title="Notifications are off on this server" body="An admin turns the Notifications module on in Settings." />
      </section>
    );
  }
  const open = (item: InboxItem) => {
    if (!item.read_at) void store.markRead([item.id]).catch(() => undefined);
    const path = openPath(item.kind, item.url, item.data);
    if (path !== "/notifications") navigate(path);
  };
  const markAll = () => {
    store.markAllRead().catch((error: unknown) => toast({ tone: "error", message: "Could not mark them read", hint: String(error) }));
  };
  const items = filter === "unread" ? state.items.filter((item) => !item.read_at) : state.items;
  return (
    <section className="page notify-page">
      <PageHeader
        title="Notifications"
        actions={
          <>
            <span className="notify-filters" role="group" aria-label="Show">
              <Chip pressed={filter === "all"} onClick={() => setFilter("all")}>
                All
              </Chip>
              <Chip pressed={filter === "unread"} onClick={() => setFilter("unread")}>
                Unread {state.unread > 0 ? <Count value={state.unread} /> : null}
              </Chip>
            </span>
            <Button icon="check" onClick={markAll} disabled={state.unread === 0}>
              Mark all read
            </Button>
          </>
        }
      />
      <PushSwitch compact />
      {!state.loaded && state.loading ? (
        <div className="notify-page__state">
          <Spinner />
        </div>
      ) : state.error && !state.loaded ? (
        <EmptyState icon="bell" title="The inbox did not load" body={state.error} action={<Button onClick={() => void store.refresh()}>Try again</Button>} />
      ) : items.length === 0 ? (
        <EmptyState icon="bell" title={filter === "unread" ? "Nothing unread" : "No notifications yet"} />
      ) : (
        groupByDay(items, now).map((group) => (
          <section key={group.label} className="notify-group" aria-label={group.label}>
            <GroupHeader label={group.label} count={group.items.length} />
            <ul className="notify-list">
              {group.items.map((item) => (
                <Row key={item.id} item={item} now={now} onOpen={open} />
              ))}
            </ul>
          </section>
        ))
      )}
      {state.nextCursor && filter === "all" ? (
        <div className="notify-page__more">
          <Button onClick={() => void store.loadMore()} busy={state.loading}>
            Load more
          </Button>
        </div>
      ) : null}
    </section>
  );
}
