// A person's picture over their initials (the initials stay visible when the picture is missing or fails).
import { urlAllowed } from "../../../../schema/url";
// The server's rule, as in every other avatar: the first letter of the first two words, uppercase.
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter((part) => part !== "")
    .map((part) => String.fromCodePoint(part.codePointAt(0) ?? 0))
    .slice(0, 2)
    .map((ch) => ch.toUpperCase())
    .join("");

/** The host's people search supplies `src`: only https or a same-origin path is ever fetched. */
export function Avatar({ name, src, size = 24 }: { name: string; src?: string | null; size?: number }) {
  return (
    <span className="os-in-avatar" style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }} aria-hidden="true">
      {initials(typeof name === "string" ? name : "") || "?"}
      {src && urlAllowed(src, ["https"], true) ? <img key={src} src={src} alt="" referrerPolicy="no-referrer" loading="lazy" onError={(e) => (e.currentTarget.hidden = true)} /> : null}
    </span>
  );
}
