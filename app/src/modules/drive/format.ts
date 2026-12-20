// Words and numbers for Drive: sizes, dates, quota, roles and what kind of file an item is.
import type { DriveItem, DriveQuota, LinkRole, MemberRole, QuotaState, ShareRole } from "./types";
import { formatAgo, formatDate as formatDay, formatDateTime as formatMoment, todayDate } from "../erp/format";

const locale = (): string | undefined => (typeof navigator === "undefined" ? undefined : navigator.language);

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

/** "12 KB", "1.4 GB": steps of 1024, the number in the person's language. */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "";
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: digits }).format(value)} ${UNITS[unit]}`;
}

/** A date as `Dec 1`, with the year outside the current year: the same rule as every other module. */
export function formatDate(value: string | null | undefined, today = todayDate()): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatDay(value, locale(), today);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDay(todayDate(date), locale(), today);
}

/** A moment as `Dec 1, 3:04 PM`, with the year outside the current year: the shared rule. */
export function formatDateTime(value: string | null | undefined, now = new Date()): string {
  return formatMoment(value, locale(), now);
}

/** "just now", "5 min ago", "3 h ago", "yesterday", else the date: the shared wording. */
export function formatWhen(value: string | null | undefined, now = Date.now()): string {
  return formatAgo(value, locale(), new Date(now));
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "2.1 GB of 10 GB used", or "2.1 GB used" without a limit. */
export function quotaText(quota: DriveQuota): string {
  if (quota.total === null) return `${formatBytes(quota.used)} used`;
  return `${formatBytes(quota.used)} of ${formatBytes(quota.total)} used`;
}

/** What the quota state says beside the numbers; nothing while it is normal. */
export const QUOTA_WORDS: Record<QuotaState, { label: string; tone: "ok" | "warn" | "error" } | null> = {
  normal: null,
  nearing: { label: "Filling up", tone: "warn" },
  critical: { label: "Almost full", tone: "error" },
  exceeded: { label: "Full", tone: "error" },
};

export const SHARE_ROLES: readonly { value: ShareRole; label: string }[] = [
  { value: "viewer", label: "Can view" },
  { value: "editor", label: "Can edit" },
];

export const MEMBER_ROLES: readonly { value: MemberRole; label: string }[] = [
  { value: "viewer", label: "Viewer" },
  { value: "editor", label: "Editor" },
  { value: "manager", label: "Manager" },
];

export const LINK_ROLES: readonly { value: LinkRole; label: string; folderOnly?: boolean }[] = [
  { value: "view", label: "Can view" },
  { value: "edit", label: "Can edit" },
  { value: "upload", label: "Can only add files", folderOnly: true },
];

export const roleLabel = (role: MemberRole): string => MEMBER_ROLES.find((entry) => entry.value === role)?.label ?? role;
export const shareRoleLabel = (role: ShareRole): string => SHARE_ROLES.find((entry) => entry.value === role)?.label ?? role;
export const linkRoleLabel = (role: LinkRole): string => LINK_ROLES.find((entry) => entry.value === role)?.label ?? role;

/** The file name's extension, lowercase and without the dot; empty for none. */
export function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

export type FileType = "folder" | "image" | "pdf" | "text" | "document" | "spreadsheet" | "presentation" | "video" | "audio" | "archive" | "file";

const BY_EXTENSION: Record<string, FileType> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", bmp: "image", avif: "image", heic: "image",
  pdf: "pdf",
  txt: "text", md: "text", csv: "text", tsv: "text", json: "text", xml: "text", yaml: "text", yml: "text", log: "text", ini: "text", toml: "text",
  html: "text", css: "text", js: "text", ts: "text", py: "text", sh: "text", sql: "text", rs: "text", go: "text",
  doc: "document", docx: "document", odt: "document", rtf: "document",
  xls: "spreadsheet", xlsx: "spreadsheet", ods: "spreadsheet",
  ppt: "presentation", pptx: "presentation", odp: "presentation",
  mp4: "video", mov: "video", webm: "video", mkv: "video",
  mp3: "audio", wav: "audio", ogg: "audio", flac: "audio", m4a: "audio",
  zip: "archive", tar: "archive", gz: "archive", "7z": "archive", rar: "archive",
};

/** What kind of file an item is, from its type and then its name. */
export function fileType(item: Pick<DriveItem, "kind" | "name" | "mime_type">): FileType {
  if (item.kind === "folder") return "folder";
  const mime = (item.mime_type ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  const byName = BY_EXTENSION[extension(item.name)];
  if (byName) return byName;
  if (mime.startsWith("text/") || mime === "application/json") return "text";
  if (mime.includes("wordprocessing") || mime.includes("opendocument.text") || mime === "application/msword") return "document";
  if (mime.includes("spreadsheet") || mime.includes("ms-excel")) return "spreadsheet";
  if (mime.includes("presentation") || mime.includes("ms-powerpoint")) return "presentation";
  return "file";
}

/** The words for a file type in the list's Kind column. */
export const TYPE_WORDS: Record<FileType, string> = {
  folder: "Folder",
  image: "Image",
  pdf: "PDF",
  text: "Text",
  document: "Document",
  spreadsheet: "Spreadsheet",
  presentation: "Presentation",
  video: "Video",
  audio: "Audio",
  archive: "Archive",
  file: "File",
};

/** Office files: no editor in the app yet, so they preview and download. */
export const isOffice = (type: FileType): boolean => type === "document" || type === "spreadsheet" || type === "presentation";

/** `name (2).ext` for a name that is taken, keeping the extension. */
export function nextFreeName(name: string, taken: (candidate: string) => boolean): string {
  const ext = extension(name);
  const base = ext ? name.slice(0, -(ext.length + 1)) : name;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = ext ? `${base} (${n}).${ext}` : `${base} (${n})`;
    if (!taken(candidate)) return candidate;
  }
  return `${base} (${Date.now()})${ext ? `.${ext}` : ""}`;
}

/** The contract's name rule, checked before sending: 1 to 255 characters, no slashes or control characters. */
export function nameProblem(name: string): string | null {
  if (!name.length) return "Enter a name.";
  if ([...name].length > 255) return "Use at most 255 characters.";
  if (name !== name.trim()) return "Remove the spaces at the start or end.";
  if (name === "." || name === "..") return "Pick another name.";
  if ([...name].some((char) => char === "/" || char === "\\" || (char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f")) return "Leave out slashes and control characters.";
  return null;
}

/** Engines people know by name, by the last part of their image's path. */
const ENGINE_NAMES: Record<string, string> = { opencloud: "OpenCloud", tika: "Apache Tika", twenty: "Twenty" };

/** An image reference in plain words: `docker.io/opencloudeu/opencloud:9.1.2` is "OpenCloud 9.1.2". */
export function engineName(image: string): string {
  const ref = image.split("@")[0] ?? image;
  const slash = ref.lastIndexOf("/");
  const last = ref.slice(slash + 1);
  const colon = last.indexOf(":");
  const repo = colon < 0 ? last : last.slice(0, colon);
  const tag = colon < 0 ? "" : last.slice(colon + 1);
  const name = Object.hasOwn(ENGINE_NAMES, repo) ? (ENGINE_NAMES[repo] as string) : (repo ? repo.charAt(0).toUpperCase() + repo.slice(1) : image);
  return tag && tag !== "latest" ? `${name} ${tag.replace(/^v(?=\d)/, "")}` : name;
}
