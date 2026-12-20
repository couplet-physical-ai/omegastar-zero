import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "../../api/client";
import { startEarly, takeEarly } from "../../shell/early";
import { useGate } from "../../shell/gate";
import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import {
  Avatar,
  Button,
  CopyButton,
  DateField,
  Dialog,
  EmptyState,
  type FieldBinding,
  FieldLabel,
  FormDialog,
  formKey,
  Icon,
  PageHeader,
  Spinner,
  Switch,
  TextField,
  cx,
  lookupPerson,
  ModuleNotReady,
  NoAccess,
  useForm,
  useToast,
} from "../../ui";
import { type Call, holdStage, joinCall, leaveCall, nameCall } from "./active";
import { useCallState } from "./call";
import { type StartValues, startRules, startServerFields } from "./rules";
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

/** The rooms the list shows. */
const listRooms = (): Promise<RoomPage> => api.get<RoomPage>(`${ROOT}/rooms`, { limit: 100 });

/** A personal link into `slug`'s call, valid for an hour. */
const requestJoin = (slug: string): Promise<JoinLink> => api.post<JoinLink>(`${ROOT}/rooms/${encodeURIComponent(slug)}/join`);

/** What Meetings does, in the line under its title while it cannot open. */
const ABOUT = "Video calls on this server, with a link to share.";

export default function MeetingsPage() {
  // The status is asked on every visit. When it last said Meetings is on,
  // the rooms list mounts at once and asks for its own rooms; nothing of the status is shown.
  // With the list not on screen yet, the rooms are asked for beside the status instead of after it.
  const status = useGate(
    "meet",
    (showing) => {
      if (!showing) startEarly("meet/rooms", listRooms);
      return api.get<MeetStatus>(`${ROOT}/status`);
    },
    "meet-status",
    (answer) => gateOf(answer) === "rooms",
  );
  if (!status.data) {
    // A status that did not reach the server keeps the marker: the list says itself whether the rooms load.
    if (status.kept && (!status.error || status.error.status === 0)) return <Rooms />;
    if (status.loading) {
      return (
        <section className="meet meet--center">
          <Spinner label="Loading meetings" />
        </section>
      );
    }
    if (status.error?.status === 403) return <NoAccess title="Meetings" about={ABOUT} permission="Meetings access" />;
    return (
      <section className="meet meet--center">
        <EmptyState icon="video" title="Meetings did not load" body={status.error?.message} action={<Button onClick={status.reload}>Try again</Button>} />
      </section>
    );
  }
  const gate = gateOf(status.data);
  if (gate === "no_domain") return <NoDomain />;
  if (gate === "off") return <TurnedOff onOn={status.reload} />;
  return <Rooms />;
}

/** Meetings install with the server's domain: video calls run at meet.<domain>. */
function NoDomain() {
  const { isAdmin } = useSession();
  const { navigate } = useRouter();
  return (
    <ModuleNotReady
      title="Meetings"
      about={ABOUT}
      icon="video"
      state="not_installed"
      admin={isAdmin}
      action={{ label: "Set up a domain", onClick: () => navigate("/settings/server") }}
      note={isAdmin ? "Video calls run at meet.<your domain>, so Meetings installs when the server has a domain." : undefined}
    />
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
  return <ModuleNotReady title="Meetings" about={ABOUT} icon="video" state="off" admin={isAdmin} action={{ label: "Turn Meetings on", busy, onClick: () => void turnOn() }} />;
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

function Rooms() {
  const { me } = useSession();
  const toast = useToast();
  const rooms = useLoad(() => takeEarly("meet/rooms", listRooms), "meet-rooms");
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
  // The call runs in the shell's frame (call.tsx), so it carries on while other pages are open; back here, it shows.
  const { call: running, asked } = useCallState();
  const call = running?.owner === me.id ? running : null;
  const [selected, setSelected] = useState<string | null>(() => linked ?? call?.slug ?? null);
  const [seenAsk, setSeenAsk] = useState(asked);
  if (seenAsk !== asked) {
    setSeenAsk(asked);
    if (call) setSelected(call.slug);
  }
  const [joining, setJoining] = useState<string | null>(linked);
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState<Room | null>(null);
  const current = list.find((room) => room.slug === selected) ?? null;
  const callSlug = call?.slug;
  const callTitle = list.find((room) => room.slug === callSlug)?.title;
  useEffect(() => {
    if (callSlug && callTitle) nameCall(callSlug, callTitle);
  }, [callSlug, callTitle]);
  // A join that answers after the person left the page starts no call they cannot see.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const joinFailed = useCallback(
    (error: unknown) => toast({ message: "Could not join the call", hint: failure(error), tone: "error" }),
    [toast],
  );
  const join = (slug: string, known?: string) => {
    setJoining(slug);
    setSelected(slug);
    const title = known ?? list.find((room) => room.slug === slug)?.title ?? `Call ${slug}`;
    void requestJoin(slug)
      .then((link) => open.current && joinCall({ owner: me.id, slug, title, link }), joinFailed)
      .finally(() => setJoining(null));
  };
  const openStart = () => setStarting(true);

  useEffect(() => {
    if (!linked) return;
    window.history.replaceState(window.history.state, "", window.location.pathname);
    let live = true;
    void requestJoin(linked)
      .then(
        (link) => live && joinCall({ owner: me.id, slug: linked, title: `Call ${linked}`, link }),
        (error: unknown) => live && joinFailed(error),
      )
      .finally(() => live && setJoining(null));
    return () => {
      live = false;
    };
  }, [linked, joinFailed, me.id]);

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
      if (call?.slug === room.slug) leaveCall();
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
    if (startNow) join(room.slug, room.title);
    else setSelected(room.slug);
  };

  const inCall = call !== null && selected === call.slug;
  const title = current?.title ?? (inCall ? call.title : null);
  const canChange = current ? mayChange(current, me) : false;
  const start = (
    <Button variant="primary" size="sm" icon="plus" className="meet__start" onClick={openStart}>
      Start meeting
    </Button>
  );

  return (
    <section className={cx("meet", (selected !== null || inCall) && "meet--detail")}>
      {title ? (
        <header className="meet__bar">
          <nav className="meet__crumbs" aria-label="Breadcrumb">
            <button type="button" className="meet__back" onClick={() => setSelected(null)}>
              <Icon name="chevronLeft" size={12} />
              Meetings
            </button>
            <span className="meet__crumb-sep" aria-hidden="true">
              /
            </span>
            <span className="meet__crumb-current" aria-current="page">
              {title}
            </span>
          </nav>
          <div className="meet__actions">
            {current && canChange ? (
              <label className="meet__guests">
                <span>Guests with the link</span>
                <Switch checked={current.guests_allowed} label="Guests with the link" onChange={(allowed) => void setGuests(current, allowed)} />
              </label>
            ) : null}
            {current?.link ? <CopyButton text={current.link} label="Copy invite link" /> : null}
            {start}
          </div>
        </header>
      ) : (
        // The list's bar is the shared page header, so its title matches every other module's.
        <PageHeader title="Meetings" actions={start} />
      )}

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

      <div className={cx("meet__main", inCall && "meet__main--call")}>
        {inCall ? (
          <CallView title={title ?? call.title} call={call} />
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

      {starting ? <StartDialog onClose={() => setStarting(false)} onMade={made} /> : null}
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

function CallView({ title, call }: { title: string; call: Call }) {
  return (
    <div className="meet__room-view meet__room-view--call">
      <div className="meet__call-head">
        <div>
          <h1 className="meet__title">{title}</h1>
          <p className="meet__subtitle">
            {call.link.moderator ? "You are the host" : "You are in as yourself"}
            <code className="meet__link">{shownLink(call.link.url)}</code>
          </p>
        </div>
        <div className="meet__call-actions">
          <a className="ui-btn ui-btn--sm" href={call.link.url} target="_blank" rel="noreferrer" onClick={leaveCall}>
            Open in a new window
          </a>
          <Button size="sm" variant="danger" onClick={leaveCall}>
            Leave
          </Button>
        </div>
      </div>
      {/* The shell's call frame is laid over this box: moving the frame into the page would reload it and drop the call. */}
      <div className="meet__stage" ref={holdStage} />
      <p className="meet__muted meet__foot">
        Video runs on this server&apos;s own Jitsi Meet. Signed-in people start rooms; anyone with the link can join while guests are allowed.
      </p>
    </div>
  );
}

function StartDialog({ onClose, onMade }: { onClose: () => void; onMade: (room: Room, now: boolean) => void }) {
  const form = useForm({
    formKey: formKey("meet", "start"),
    initial: { title: "", when: "", guests: true } as StartValues,
    rules: startRules,
    serverFields: startServerFields,
    afterSuccess: "reset",
    onSubmit: async (values: StartValues) => {
      const body = newRoom(values.title, values.guests, values.when);
      return { room: await api.post<Room>(`${ROOT}/rooms`, body), now: !body.starts_at };
    },
    onSuccess: ({ room, now }) => onMade(room, now),
  });
  const guests = form.field("guests");
  return (
    <FormDialog form={form} title="Start a meeting" submit={form.values.when ? "Schedule" : "Start now"} onClose={onClose} className="meet__form">
      <TextField name="title" label="Title" placeholder="Weekly ops review" />
      <DateField name="when" label="Starts" withTime hint="Leave empty to start now." />
      <div className="meet__guests meet__guests--form">
        <FieldLabel field={guests as FieldBinding}>Guests with the link</FieldLabel>
        <Switch id={guests.id} checked={guests.value} label="Guests with the link" onChange={guests.onChange} />
      </div>
    </FormDialog>
  );
}
