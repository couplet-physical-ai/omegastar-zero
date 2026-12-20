import { type PointerEvent, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../../api/client";
import { useOptionalSession } from "../../shell/session";
import { FieldMark, Form, FormField, formKey, SelectField, Sheet, TextField, useForm } from "../../ui";
import { clampCrop, type CropState, sourceRect } from "./crop";
import { EmojiPicker } from "./EmojiPicker";
import { Avatar, EmojiGlyph, Icon, Modal, Popover, usePhone } from "./parts";
import { type ChatState, presenceOf } from "./reducer";
import { type ProfileValues, profileRules, profileServerFields } from "./rules";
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
  const phone = usePhone();
  const user = state.users[userId];
  if (!user) return null;
  const presence = presenceOf(state.presences[userId], state.serverNow);
  const status = state.statuses[userId];
  const time = localTime(user.timezone);
  const isMe = userId === state.me;
  const details = (
    <>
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
    </>
  );
  if (phone) {
    // A phone shows the profile in a bottom sheet: the name is the sheet's title, the photo sits beside the details.
    return (
      <Sheet open title={user.full_name} onClose={onClose}>
        <div className="chat-profile-sheet">
          <Avatar name={user.full_name} url={avatarUrl(user.avatar_url, rewrite)} size={64} />
          <div className="chat-profile-sheet-body">{details}</div>
        </div>
      </Sheet>
    );
  }
  const top = Math.min(window.innerHeight - 330, Math.max(8, anchor.top));
  const left = anchor.right + 8 + 300 > window.innerWidth ? Math.max(8, anchor.left - 308) : anchor.right + 8;
  return (
    <Popover onClose={onClose} className="chat-profile" style={{ top, left }}>
      <div className="chat-profile-photo">
        <Avatar name={user.full_name} url={avatarUrl(user.avatar_url, rewrite)} size={96} />
      </div>
      <div className="chat-profile-body">
        <h3>{user.full_name}</h3>
        {details}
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
  const [chat] = useState<ProfileValues>(() => {
    const me = state.users[state.me];
    const status = state.statuses[state.me];
    return {
      name: me?.full_name ?? "",
      title: "",
      pronouns: "",
      timezone: me?.timezone || new Intl.DateTimeFormat().resolvedOptions().timeZone,
      statusText: status?.status_text ?? "",
      statusEmoji: status?.emoji_name ?? "",
    };
  });
  const [loaded, setLoaded] = useState<{ personId: string; initial: ProfileValues; error: string } | null>(null);
  // Inside the shell the signed-in person's id is known, so the People profile is asked for at once.
  const sessionId = useOptionalSession()?.me.id ?? null;

  useEffect(() => {
    let live = true;
    (async () => {
      const id = sessionId ?? personIdOf(await api.get<unknown>("/api/me"));
      const p = await api.get<PersonProfile>(`/api/v1/people/${encodeURIComponent(id)}`);
      if (!live) return;
      setLoaded({
        personId: id,
        error: "",
        initial: {
          name: p.name ?? chat.name,
          title: p.title ?? "",
          pronouns: p.pronouns ?? "",
          timezone: p.timezone || chat.timezone,
          statusText: chat.statusText || (p.status_text ?? ""),
          statusEmoji: chat.statusEmoji || (p.status_emoji ?? ""),
        },
      });
    })().catch((e: unknown) => live && setLoaded({ personId: "me", initial: chat, error: chatErrorMessage(e) }));
    return () => {
      live = false;
    };
  }, [chat, sessionId]);

  if (!loaded) {
    return (
      <Modal title="Edit your profile" onClose={onClose} width={640}>
        <p className="chat-muted">Loading your profile…</p>
      </Modal>
    );
  }
  return <ProfileForm {...loaded} state={state} rewrite={rewrite} onClose={onClose} onStatus={onStatus} />;
}

function ProfileForm({
  personId,
  initial,
  error: loadError,
  state,
  rewrite,
  onClose,
  onStatus,
}: {
  personId: string;
  initial: ProfileValues;
  error: string;
  state: ChatState;
  rewrite: RewriteOptions;
  onClose(): void;
  onStatus(text: string, emojiName: string): Promise<void>;
}) {
  const me = state.users[state.me];
  const [picker, setPicker] = useState(false);
  // The photo is cropped on the page and sent as an image; like any file it stays out of the draft.
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [crop, setCrop] = useState<CropState>({ zoom: 1, dx: 0, dy: 0 });
  const drag = useRef<{ x: number; y: number; crop: CropState } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const timezones = useMemo(() => zones(), []);

  const croppedBlob = (): Promise<Blob | null> => {
    if (!image) return Promise.resolve(null);
    const r = sourceRect(image.naturalWidth, image.naturalHeight, VIEWPORT, crop);
    const canvas = document.createElement("canvas");
    canvas.width = OUTPUT;
    canvas.height = OUTPUT;
    canvas.getContext("2d")?.drawImage(image, r.x, r.y, r.size, r.size, 0, 0, OUTPUT, OUTPUT);
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  };

  const form = useForm({
    formKey: formKey("chat", "profile", personId),
    initial,
    rules: profileRules,
    serverFields: profileServerFields,
    onSubmit: async (values: ProfileValues) => {
      const id = encodeURIComponent(personId);
      await api.patch(`/api/v1/people/${id}`, {
        name: values.name.trim(),
        title: values.title.trim(),
        pronouns: values.pronouns.trim(),
        timezone: values.timezone,
        status_text: values.statusText.trim(),
        status_emoji: values.statusEmoji,
      });
      const failed: string[] = [];
      try {
        const blob = await croppedBlob();
        if (blob) await api.upload(`/api/v1/people/${id}/photo`, new File([blob], "photo.png", { type: "image/png" }), "file");
      } catch (e) {
        failed.push(`Photo: ${chatErrorMessage(e)}`);
      }
      try {
        await onStatus(values.statusText.trim(), values.statusEmoji);
      } catch (e) {
        failed.push(`Status: ${chatErrorMessage(e)}`);
      }
      if (failed.length) throw new Error(failed.join(" "));
    },
    onSuccess: onClose,
  });
  const emoji = form.field("statusEmoji");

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

  const zone = form.values.timezone;
  const zoneOptions = (timezones.includes(zone) ? timezones : [zone, ...timezones]).map((z) => ({ value: z, label: z.replace(/_/g, " ") }));

  return (
    <Modal
      title="Edit your profile"
      onClose={onClose}
      width={640}
      footer={
        <>
          <button
            type="button"
            className="ui-btn"
            disabled={form.submitting}
            onClick={() => {
              form.discard();
              onClose();
            }}
          >
            Cancel
          </button>
          <button type="submit" form={form.id} className="ui-btn ui-btn--primary" disabled={form.submitting}>
            {form.submitting ? "Saving…" : "Save changes"}
          </button>
        </>
      }
    >
      <div className="chat-edit-profile">
        <Form form={form} className="chat-form">
          <TextField name="name" label="Full name" />
          <TextField name="title" label="Title" placeholder="e.g. Design lead" />
          <TextField name="pronouns" label="Pronouns" placeholder="e.g. she/her" />
          <SelectField name="timezone" label="Time zone" options={zoneOptions} />
          <FormField name="statusText" label="Status">
            {(field) => (
              <div className="chat-status-row">
                <button type="button" className="ui-btn chat-status-emoji" onClick={() => setPicker(true)} aria-label="Status emoji">
                  {emoji.value ? <EmojiGlyph name={emoji.value} /> : <Icon name="smile" />}
                </button>
                <input {...form.input("statusText")} id={field.id} className="ui-input" placeholder="What's your status?" />
                {field.value || emoji.value ? (
                  <button type="button" className="chat-icon-btn" aria-label="Clear status" onClick={() => form.patch({ statusText: "", statusEmoji: "" })}>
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
                      emoji.onChange(name);
                    }}
                  />
                ) : null}
              </div>
            )}
          </FormField>
          {loadError ? <p className="chat-muted chat-small">Could not load your People profile: {loadError}</p> : null}
        </Form>
        <div className="chat-photo-col">
          <span className="chat-field-label">
            Profile photo
            <FieldMark required={false} />
          </span>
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
              <Avatar name={form.values.name || "?"} url={avatarUrl(me?.avatar_url, rewrite)} size={VIEWPORT / 1.5} />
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
