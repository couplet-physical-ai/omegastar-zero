import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { ApiError, api } from "../../api/client";
import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Avatar, Button, CopyButton, Dialog, EmptyState, Field, Icon, Input, Spinner, Switch, cx, lookupPerson, useToast } from "../../ui";
import {
  gateOf,
  groupRooms,
  linkedJoin,
  mayChange,
  newRoom,
  roomMeta,
  shownLink,
  type JoinLink,
  type MeetStatus,
  type Room,
  type RoomPage,
} from "./state";
import "./meet.css";

const ROOT = "/api/v1/meet";
/** How often the list refreshes who is in which call. */
const REFRESH_MS = 20_000;

const failure = (error: unknown): string => (error instanceof ApiError ? error.hint || error.message : String(error));

/** Marks the field the dialog focuses when it opens; React's own `autoFocus` runs before the dialog shows. */
const autofocus = (input: HTMLInputElement | null) => input?.setAttribute("autofocus", "");

/** A personal link into `slug`'s call, valid for an hour. */
const requestJoin = (slug: string): Promise<JoinLink> => api.post<JoinLink>(`${ROOT}/rooms/${encodeURIComponent(slug)}/join`);

export default function MeetingsPage() {
  const status = useLoad(() => api.get<MeetStatus>(`${ROOT}/status`), "meet-status");
  if (!status.data) {
    if (status.loading) {
      return (
        <section className="meet meet--center">
          <Spinner label="Loading meetings" />
        </section>
      );
    }
    const denied = status.error?.status === 403;
    return (
      <section className="meet meet--center">
        <EmptyState
          icon="video"
          title={denied ? "You do not have access to meetings" : "Meetings did not load"}
          body={denied ? "Ask an admin to give you the meetings permission." : status.error?.message}
          action={denied ? null : <Button onClick={status.reload}>Try again</Button>}
        />
      </section>
    );
  }
  const gate = gateOf(status.data);
  if (gate === "no_domain") return <NoDomain />;
  if (gate === "off") return <TurnedOff onOn={status.reload} />;
  return <Rooms />;
}

function NoDomain() {
  const { isAdmin } = useSession();
  const { navigate } = useRouter();
  return (
    <section className="meet meet--center">
      <EmptyState
        icon="video"
        title="Set up a domain to turn on meetings"
        body={
          isAdmin
            ? "Video calls run at meet.<your domain> on this server. Once the server has a domain, meetings turn on in the same step."
            : "Video calls run at meet.<domain> on this server, which needs a domain first. Ask an admin to set one up."
        }
        action={isAdmin ? <Button variant="primary" onClick={() => navigate("/settings/server")}>Set up a domain</Button> : null}
      />
    </section>
  );
}

function TurnedOff({ onOn }: { onOn: () => void }) {
  const { isAdmin } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const turnOn = async () => {
    setBusy(true);
    try {
      await api.post(`${ROOT}/enable`, {});
      toast({ message: "Meetings are on", tone: "ok" });
      onOn();
    } catch (error) {
      toast({ message: "Meetings did not turn on", hint: failure(error), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="meet meet--center">
      <EmptyState
        icon="video"
        title="Meetings are off"
        body={isAdmin ? "The server has a domain, but its video calls are turned off." : "An admin turned video calls off on this server."}
        action={
          isAdmin ? (
            <Button variant="primary" busy={busy} onClick={() => void turnOn()}>
              Turn on meetings
            </Button>
          ) : null
        }
      />
    </section>
  );
}

/** Names of the people who made `rooms`, by id, as the directory answers. */
function useMakers(rooms: readonly Room[]): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(() => new Map());
  const ids = [...new Set(rooms.map((room) => room.created_by))].toSorted().join(",");
  useEffect(() => {
    let live = true;
    const wanted = ids ? ids.split(",") : [];
    void Promise.all(wanted.map(async (id) => [id, (await lookupPerson(id))?.name ?? ""] as const)).then((pairs) => {
      if (live) setNames(new Map(pairs.filter(([, name]) => name)));
    });
    return () => {
      live = false;
    };
  }, [ids]);
  return names;
}

interface Call {
  slug: string;
  link: JoinLink;
}

function Rooms() {
  const { me } = useSession();
  const toast = useToast();
  const rooms = useLoad(() => api.get<RoomPage>(`${ROOT}/rooms`, { limit: 100 }), "meet-rooms");
  const { reload } = rooms;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(new Date());
      reload();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [reload]);
  const list = useMemo(() => rooms.data?.items ?? [], [rooms.data]);
  const groups = useMemo(() => groupRooms(list), [list]);
  const makers = useMakers(list);
  const [linked] = useState(() => linkedJoin(window.location.search));
  const [selected, setSelected] = useState<string | null>(linked);
  const [call, setCall] = useState<Call | null>(null);
  const [joining, setJoining] = useState<string | null>(linked);
  const [starting, setStarting] = useState(false);
  const [startRound, setStartRound] = useState(0);
  const [deleting, setDeleting] = useState<Room | null>(null);
  const current = list.find((room) => room.slug === selected) ?? null;

  const joinFailed = useCallback(
    (error: unknown) => toast({ message: "Could not join the call", hint: failure(error), tone: "error" }),
    [toast],
  );
  const join = (slug: string) => {
    setJoining(slug);
    setSelected(slug);
    void requestJoin(slug)
      .then((link) => setCall({ slug, link }), joinFailed)
      .finally(() => setJoining(null));
  };
  const openStart = () => {
    setStartRound((round) => round + 1);
    setStarting(true);
  };

  useEffect(() => {
    if (!linked) return;
    window.history.replaceState(window.history.state, "", window.location.pathname);
    let live = true;
    void requestJoin(linked)
      .then(
        (link) => live && setCall({ slug: linked, link }),
        (error: unknown) => live && joinFailed(error),
      )
      .finally(() => live && setJoining(null));
    return () => {
      live = false;
    };
  }, [linked, joinFailed]);

  const setGuests = async (room: Room, allowed: boolean) => {
    try {
      await api.patch(`${ROOT}/rooms/${room.id}`, { guests_allowed: allowed });
      reload();
    } catch (error) {
      toast({ message: "Could not change who may join", hint: failure(error), tone: "error" });
    }
  };

  const remove = async (room: Room) => {
    try {
      await api.del(`${ROOT}/rooms/${room.id}`);
      if (call?.slug === room.slug) setCall(null);
      setSelected(null);
      setDeleting(null);
      reload();
    } catch (error) {
      toast({ message: "Could not delete the meeting", hint: failure(error), tone: "error" });
    }
  };

  const made = (room: Room, startNow: boolean) => {
    setStarting(false);
    reload();
    if (startNow) join(room.slug);
    else setSelected(room.slug);
  };

  const inCall = call !== null && selected === call.slug;
  const title = current?.title ?? (inCall ? `Call ${call.slug}` : null);
  const canChange = current ? mayChange(current, me) : false;

  return (
    <section className={cx("meet", (selected !== null || inCall) && "meet--detail")}>
      <header className="meet__bar">
        <nav className="meet__crumbs" aria-label="Breadcrumb">
          {title ? (
            <>
              <button type="button" className="meet__back" onClick={() => setSelected(null)}>
                <Icon name="chevronLeft" size={12} />
                Meetings
              </button>
              <span aria-hidden="true">/</span>
              <span className="meet__crumb-current" aria-current="page">
                {title}
              </span>
            </>
          ) : (
            <h1 className="meet__crumb-current">Meetings</h1>
          )}
        </nav>
        <div className="meet__actions">
          {current && canChange ? (
            <label className="meet__guests">
              <span>Guests with the link</span>
              <Switch checked={current.guests_allowed} label="Guests with the link" onChange={(allowed) => void setGuests(current, allowed)} />
            </label>
          ) : null}
          {current?.link ? <CopyButton text={current.link} label="Copy invite link" /> : null}
          <Button variant="primary" size="sm" icon="plus" onClick={openStart}>
            Start meeting
          </Button>
        </div>
      </header>

      <aside className="meet__list" aria-label="Meetings">
        {rooms.loading && !rooms.data ? (
          <div className="meet__list-state">
            <Spinner label="Loading rooms" />
          </div>
        ) : list.length === 0 ? (
          <div className="meet__list-state">
            <p className="meet__muted">No meetings yet. Start one and share the link.</p>
          </div>
        ) : (
          <>
            <RoomGroup label="Live now" rooms={groups.live} makers={makers} selected={selected} now={now} onPick={setSelected} live />
            <RoomGroup label="Coming up" rooms={groups.upcoming} makers={makers} selected={selected} now={now} onPick={setSelected} />
            <RoomGroup label="Rooms" rooms={groups.open} makers={makers} selected={selected} now={now} onPick={setSelected} />
            <RoomGroup label="Recent" rooms={groups.ended} makers={makers} selected={selected} now={now} onPick={setSelected} />
          </>
        )}
      </aside>

      <div className="meet__main">
        {inCall ? (
          <CallView title={title ?? call.slug} call={call} onLeave={() => setCall(null)} />
        ) : current ? (
          <RoomView
            room={current}
            maker={makers.get(current.created_by)}
            now={now}
            busy={joining === current.slug}
            canChange={canChange}
            onJoin={() => join(current.slug)}
            onDelete={() => setDeleting(current)}
          />
        ) : (
          <div className="meet__empty">
            <EmptyState
              icon="video"
              title="Start a meeting or pick a room"
              body="Everyone signed in joins as themselves. People outside join with the link while a room lets guests in."
              action={
                <Button variant="primary" icon="plus" onClick={openStart}>
                  Start meeting
                </Button>
              }
            />
          </div>
        )}
      </div>

      <StartDialog key={startRound} open={starting} onClose={() => setStarting(false)} onMade={made} />
      <Dialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete this meeting?"
        footer={
          <>
            <Button onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => deleting && void remove(deleting)}>
              Delete
            </Button>
          </>
        }
      >
        <p className="meet__dialog-text">Its link stops working, including for anyone in the call when they next join.</p>
      </Dialog>
    </section>
  );
}

function RoomGroup({
  label,
  rooms,
  makers,
  selected,
  now,
  onPick,
  live = false,
}: {
  label: string;
  rooms: readonly Room[];
  makers: Map<string, string>;
  selected: string | null;
  now: Date;
  onPick: (slug: string) => void;
  live?: boolean;
}) {
  if (rooms.length === 0) return null;
  return (
    <section className="meet__group" aria-label={label}>
      <h2 className="meet__group-label">{label}</h2>
      <ul className="meet__rooms">
        {rooms.map((room) => (
          <li key={room.id}>
            <button
              type="button"
              className={cx("meet__room", room.slug === selected && "is-selected")}
              aria-current={room.slug === selected ? "true" : undefined}
              onClick={() => onPick(room.slug)}
            >
              <span className="meet__room-title">
                {live ? <span className="meet__live-dot" aria-label="Live" role="img" /> : null}
                {room.title}
              </span>
              <span className="meet__room-meta">{roomMeta(room, makers.get(room.created_by), now)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RoomView({
  room,
  maker,
  now,
  busy,
  canChange,
  onJoin,
  onDelete,
}: {
  room: Room;
  maker: string | undefined;
  now: Date;
  busy: boolean;
  canChange: boolean;
  onJoin: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="meet__room-view">
      <h1 className="meet__title">{room.title}</h1>
      <p className="meet__subtitle">
        {roomMeta(room, maker, now)}
        {room.link ? <code className="meet__link">{shownLink(room.link)}</code> : null}
      </p>
      <div className="meet__stage meet__stage--idle">
        <div className="meet__prejoin">
          {maker ? <Avatar name={maker} size={56} /> : <Icon name="video" size={28} />}
          <p>{room.status === "live" ? `${room.participants ?? 0} in the call` : "Nobody is in the call yet"}</p>
          <Button variant="primary" busy={busy} onClick={onJoin}>
            {room.status === "live" ? "Join the call" : "Start the call"}
          </Button>
        </div>
      </div>
      <div className="meet__foot">
        <p className="meet__muted">
          Video runs on this server&apos;s own Jitsi Meet. {room.guests_allowed ? "Anyone with the link can join." : "Only people signed in here can join."}
        </p>
        {canChange ? (
          <Button size="sm" variant="ghost" icon="trash" onClick={onDelete}>
            Delete
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function CallView({ title, call, onLeave }: { title: string; call: Call; onLeave: () => void }) {
  return (
    <div className="meet__room-view">
      <div className="meet__call-head">
        <div>
          <h1 className="meet__title">{title}</h1>
          <p className="meet__subtitle">
            {call.link.moderator ? "You are the host" : "You are in as yourself"}
            <code className="meet__link">{shownLink(call.link.url)}</code>
          </p>
        </div>
        <div className="meet__call-actions">
          <a className="ui-btn ui-btn--sm" href={call.link.url} target="_blank" rel="noreferrer" onClick={onLeave}>
            Open in a new window
          </a>
          <Button size="sm" variant="danger" onClick={onLeave}>
            Leave
          </Button>
        </div>
      </div>
      <div className="meet__stage">
        {/* oxlint-disable-next-line react/iframe-missing-sandbox -- the call runs on meet.<domain>, another origin already, and needs its own storage, camera and microphone */}
        <iframe
          className="meet__frame"
          title={`Call: ${title}`}
          src={call.link.url}
          allow="camera; microphone; display-capture; fullscreen; autoplay; clipboard-write"
          allowFullScreen
        />
      </div>
      <p className="meet__muted meet__foot">
        Video runs on this server&apos;s own Jitsi Meet. Signed-in people start rooms; anyone with the link can join while guests are allowed.
      </p>
    </div>
  );
}

function StartDialog({ open, onClose, onMade }: { open: boolean; onClose: () => void; onMade: (room: Room, now: boolean) => void }) {
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [when, setWhen] = useState("");
  const [guests, setGuests] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const body = newRoom(title, guests, when);
    if (!body.title) {
      setError("Give the meeting a title.");
      return;
    }
    setBusy(true);
    try {
      const room = await api.post<Room>(`${ROOT}/rooms`, body);
      onMade(room, !body.starts_at);
    } catch (failed) {
      if (failed instanceof ApiError && failed.status === 400) setError(failed.message);
      else toast({ message: "Could not make the meeting", hint: failure(failed), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Start a meeting"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="meet-start" busy={busy}>
            {when ? "Schedule" : "Start now"}
          </Button>
        </>
      }
    >
      <form id="meet-start" className="meet__form" onSubmit={(event) => void submit(event)}>
        <Field label="Title" error={error}>
          {(id) => (
            <input
              id={id}
              ref={autofocus}
              className="ui-input"
              value={title}
              placeholder="Weekly ops review"
              onChange={(event) => setTitle(event.target.value)}
            />
          )}
        </Field>
        <Field label="Starts" hint="Leave empty to start now.">
          {(id) => <Input id={id} type="datetime-local" value={when} onChange={(event) => setWhen(event.target.value)} />}
        </Field>
        <label className="meet__guests meet__guests--form">
          <span>Guests with the link</span>
          <Switch checked={guests} label="Guests with the link" onChange={setGuests} />
        </label>
      </form>
    </Dialog>
  );
}
