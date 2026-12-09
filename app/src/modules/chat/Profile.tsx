import { type PointerEvent, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../../api/client";
import { clampCrop, type CropState, sourceRect } from "./crop";
import { EmojiPicker } from "./EmojiPicker";
import { Avatar, EmojiGlyph, Icon, Modal, Popover } from "./parts";
import { type ChatState, presenceOf } from "./reducer";
import { avatarUrl, type RewriteOptions } from "./sanitize";
import { chatErrorMessage } from "./zulip";

export function localTime(timezone: string | undefined, now = new Date()): string | null {
  if (!timezone) return null;
  try {
    return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: timezone }).format(now);
  } catch {
    return null;
  }
}

export function ProfilePopover({
  state,
  userId,
  anchor,
  rewrite,
  emojiCode,
  onClose,
  onMessage,
  onEdit,
}: {
  state: ChatState;
  userId: number;
  anchor: DOMRect;
  rewrite: RewriteOptions;
  emojiCode(name: string): string | undefined;
  onClose(): void;
  onMessage(userId: number): void;
  onEdit(): void;
}) {
  const user = state.users[userId];
  if (!user) return null;
  const presence = presenceOf(state.presences[userId], state.serverNow);
  const status = state.statuses[userId];
  const time = localTime(user.timezone);
  const isMe = userId === state.me;
  const top = Math.min(window.innerHeight - 330, Math.max(8, anchor.top));
  const left = anchor.right + 8 + 300 > window.innerWidth ? Math.max(8, anchor.left - 308) : anchor.right + 8;
  return (
    <Popover onClose={onClose} className="chat-profile" style={{ top, left }}>
      <div className="chat-profile-photo">
        <Avatar name={user.full_name} url={avatarUrl(user.avatar_url, rewrite)} size={96} />
      </div>
      <div className="chat-profile-body">
        <h3>{user.full_name}</h3>
        <p className="chat-profile-presence">
          <span className={`chat-presence-word ${presence}`}>
            <span className={`chat-presence chat-presence-${presence} inline`} /> {presence === "active" ? "Active" : presence === "idle" ? "Away" : "Offline"}
          </span>
          {user.is_bot ? <span className="chat-muted"> · Bot</span> : null}
        </p>
        {status?.status_text || status?.emoji_name ? (
          <p className="chat-profile-status">
            {status.emoji_name ? <EmojiGlyph name={status.emoji_name} code={status.emoji_code ?? emojiCode(status.emoji_name)} /> : null} {status.status_text}
          </p>
        ) : null}
        <dl className="chat-profile-facts">
          {time ? (
            <>
              <dt>Local time</dt>
              <dd>{time}</dd>
            </>
          ) : null}
          {user.delivery_email ? (
            <>
              <dt>Email</dt>
              <dd>{user.delivery_email}</dd>
            </>
          ) : null}
        </dl>
        <div className="chat-profile-actions">
          {isMe ? (
            <button type="button" className="ui-btn" onClick={onEdit}>
              Edit profile
            </button>
          ) : null}
          <button type="button" className="ui-btn ui-btn--primary" onClick={() => onMessage(userId)}>
            Message
          </button>
        </div>
      </div>
    </Popover>
  );
}

interface PersonProfile {
  id?: string;
  name?: string;
  title?: string | null;
  pronouns?: string | null;
  timezone?: string | null;
  status_text?: string | null;
  status_emoji?: string | null;
}

/** The People id of the signed-in user, from `/api/me`. */
export function personIdOf(me: unknown): string {
  if (me && typeof me === "object") {
    const m = me as { person_id?: unknown; person?: { id?: unknown }; id?: unknown };
    for (const v of [m.person_id, m.person?.id, m.id]) if (typeof v === "string" && v) return v;
  }
  return "me";
}

const VIEWPORT = 240;
const OUTPUT = 512;

function zones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return ["UTC"];
  }
}

export function EditProfile({
  state,
  rewrite,
  onClose,
  onStatus,
}: {
  state: ChatState;
  rewrite: RewriteOptions;
  onClose(): void;
  onStatus(text: string, emojiName: string): Promise<void>;
}) {
  const me = state.users[state.me];
  const chatStatus = state.statuses[state.me];
  const [personId, setPersonId] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: me?.full_name ?? "",
    title: "",
    pronouns: "",
    timezone: me?.timezone || new Intl.DateTimeFormat().resolvedOptions().timeZone,
    statusText: chatStatus?.status_text ?? "",
    statusEmoji: chatStatus?.emoji_name ?? "",
  });
  const [loadError, setLoadError] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [picker, setPicker] = useState(false);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [crop, setCrop] = useState<CropState>({ zoom: 1, dx: 0, dy: 0 });
  const drag = useRef<{ x: number; y: number; crop: CropState } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const timezones = useMemo(() => zones(), []);

  useEffect(() => {
    let live = true;
    (async () => {
      const who = await api.get<unknown>("/api/me");
      const id = personIdOf(who);
      if (!live) return;
      setPersonId(id);
      const p = await api.get<PersonProfile>(`/api/v1/people/${encodeURIComponent(id)}`);
      if (!live) return;
      setForm((f) => ({
        ...f,
        name: p.name ?? f.name,
        title: p.title ?? "",
        pronouns: p.pronouns ?? "",
        timezone: p.timezone || f.timezone,
        statusText: chatStatus?.status_text ?? p.status_text ?? "",
        statusEmoji: chatStatus?.emoji_name ?? p.status_emoji ?? "",
      }));
    })().catch((e: unknown) => live && setLoadError(chatErrorMessage(e)));
    return () => {
      live = false;
    };
  }, [chatStatus?.status_text, chatStatus?.emoji_name]);

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.addEventListener("load", () => {
      setImage(img);
      setCrop({ zoom: 1, dx: 0, dy: 0 });
    });
    img.src = url;
  };

  const croppedBlob = (): Promise<Blob | null> => {
    if (!image) return Promise.resolve(null);
    const r = sourceRect(image.naturalWidth, image.naturalHeight, VIEWPORT, crop);
    const canvas = document.createElement("canvas");
    canvas.width = OUTPUT;
    canvas.height = OUTPUT;
    canvas.getContext("2d")?.drawImage(image, r.x, r.y, r.size, r.size, 0, 0, OUTPUT, OUTPUT);
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  };

  const save = async () => {
    setSaving(true);
    const failed: string[] = [];
    const id = encodeURIComponent(personId ?? "me");
    try {
      await api.patch(`/api/v1/people/${id}`, {
        name: form.name.trim(),
        title: form.title.trim(),
        pronouns: form.pronouns.trim(),
        timezone: form.timezone,
        status_text: form.statusText.trim(),
        status_emoji: form.statusEmoji,
      });
    } catch (e) {
      failed.push(`Profile: ${chatErrorMessage(e)}`);
    }
    try {
      const blob = await croppedBlob();
      if (blob) await api.upload(`/api/v1/people/${id}/photo`, new File([blob], "photo.png", { type: "image/png" }), "file");
    } catch (e) {
      failed.push(`Photo: ${chatErrorMessage(e)}`);
    }
    try {
      await onStatus(form.statusText.trim(), form.statusEmoji);
    } catch (e) {
      failed.push(`Status: ${chatErrorMessage(e)}`);
    }
    setSaving(false);
    setErrors(failed);
    if (!failed.length) onClose();
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, crop };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || !image) return;
    setCrop(clampCrop(image.naturalWidth, image.naturalHeight, VIEWPORT, { ...d.crop, dx: d.crop.dx + e.clientX - d.x, dy: d.crop.dy + e.clientY - d.y }));
  };

  const imgStyle = image
    ? (() => {
        const c = clampCrop(image.naturalWidth, image.naturalHeight, VIEWPORT, crop);
        const scale = (VIEWPORT / Math.min(image.naturalWidth, image.naturalHeight)) * c.zoom;
        const w = image.naturalWidth * scale;
        const h = image.naturalHeight * scale;
        return { width: w, height: h, left: (VIEWPORT - w) / 2 + c.dx, top: (VIEWPORT - h) / 2 + c.dy };
      })()
    : undefined;

  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  return (
    <Modal
      title="Edit your profile"
      onClose={onClose}
      width={640}
      footer={
        <>
          <button type="button" className="ui-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-btn ui-btn--primary" disabled={saving || !form.name.trim()} onClick={() => void save()}>
            {saving ? "Saving…" : "Save changes"}
          </button>
        </>
      }
    >
      <div className="chat-edit-profile">
        <div className="chat-form">
          <label className="chat-field">
            <span>Full name</span>
            <input className="ui-input" value={form.name} onChange={set("name")} maxLength={100} />
          </label>
          <label className="chat-field">
            <span>Title</span>
            <input className="ui-input" value={form.title} onChange={set("title")} placeholder="e.g. Design lead" maxLength={100} />
          </label>
          <label className="chat-field">
            <span>Pronouns</span>
            <input className="ui-input" value={form.pronouns} onChange={set("pronouns")} placeholder="e.g. she/her" maxLength={40} />
          </label>
          <label className="chat-field">
            <span>Time zone</span>
            <select className="ui-input" value={form.timezone} onChange={set("timezone")}>
              {(timezones.includes(form.timezone) ? timezones : [form.timezone, ...timezones]).map((z) => (
                <option key={z} value={z}>
                  {z.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </label>
          <div className="chat-field">
            <span>Status</span>
            <div className="chat-status-row">
              <button type="button" className="ui-btn chat-status-emoji" onClick={() => setPicker(true)} aria-label="Status emoji">
                {form.statusEmoji ? <EmojiGlyph name={form.statusEmoji} /> : <Icon name="smile" />}
              </button>
              <input className="ui-input" value={form.statusText} onChange={set("statusText")} placeholder="What's your status?" maxLength={60} />
              {form.statusText || form.statusEmoji ? (
                <button type="button" className="chat-icon-btn" aria-label="Clear status" onClick={() => setForm({ ...form, statusText: "", statusEmoji: "" })}>
                  <Icon name="close" />
                </button>
              ) : null}
              {picker ? (
                <EmojiPicker
                  className="chat-status-picker"
                  realmEmoji={state.realmEmoji}
                  onClose={() => setPicker(false)}
                  onPick={(name) => {
                    setPicker(false);
                    setForm({ ...form, statusEmoji: name });
                  }}
                />
              ) : null}
            </div>
          </div>
          {loadError ? <p className="chat-muted chat-small">Could not load your People profile: {loadError}</p> : null}
          {errors.map((e) => (
            <p key={e} className="chat-error-text">
              {e}
            </p>
          ))}
        </div>
        <div className="chat-photo-col">
          <span className="chat-field-label">Profile photo</span>
          {image ? (
            <>
              <div
                className="chat-cropper"
                style={{ width: VIEWPORT, height: VIEWPORT }}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={() => {
                  drag.current = null;
                }}
                aria-label="Drag to position the photo"
              >
                <img src={image.src} alt="" draggable={false} style={{ position: "absolute", ...imgStyle }} />
              </div>
              <label className="chat-zoom">
                <span className="chat-muted chat-small">Zoom</span>
                <input
                  type="range"
                  min={1}
                  max={4}
                  step={0.01}
                  value={crop.zoom}
                  onChange={(e) => setCrop(clampCrop(image.naturalWidth, image.naturalHeight, VIEWPORT, { ...crop, zoom: Number(e.target.value) }))}
                />
              </label>
            </>
          ) : (
            <div className="chat-photo-current">
              <Avatar name={form.name || "?"} url={avatarUrl(me?.avatar_url, rewrite)} size={VIEWPORT / 1.5} />
            </div>
          )}
          <button type="button" className="ui-btn" onClick={() => fileRef.current?.click()}>
            <Icon name="camera" size={14} /> {image ? "Choose another" : "Upload photo"}
          </button>
          <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => pickFile(e.target.files?.[0])} />
        </div>
      </div>
    </Modal>
  );
}
