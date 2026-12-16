// Credentials in a link someone typed or pasted. No editor imports: impl/link.ts uses it, and marks.ts imports link.ts.
import { authorityOf, LINK_SCHEMES } from "../../../../../schema/url";

export const isEmail = (s: string) => /^[^@/\s]+@[^@/\s]+\.[a-z]{2,}$/i.test(s);

/** Credentials in typed or pasted text: userinfo in the parsed authority (`https://u:p@h`), or before the host
 * with no scheme (`u:p@host.com/x`). An email address (`a@b.c`, `mailto:a@b.c`) has none. */
export function hasUserinfo(input: string): boolean {
  const t = input.trim();
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(t);
  const scheme = m?.[1]!.toLowerCase() ?? "";
  const authority = m ? authorityOf(scheme, t.slice(m[0].length)) : null;
  if (authority !== null) return authority.includes("@");
  if (LINK_SCHEMES.includes(scheme)) return false;
  const head = t.replace(/^\/+/, "").split(/[/?#]/)[0];
  return head!.includes("@") && (/:.*@/.test(head!) || !isEmail(t));
}
