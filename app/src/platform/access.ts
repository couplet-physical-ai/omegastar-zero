// Leaves out of a person's layout what they could only open to a "missing permission" error.
// That is no-code sections whose API they may not read (or, for forms, write), and pages left with nothing.
// The nav entries and spaces that only led there go too.
import type { Layout, LayoutNode } from "./types";

/** Whether `roles` (the signed-in person's) grant `permission`; `admin` grants every one. */
export const permits = (roles: readonly string[], permission: string): boolean =>
  roles.includes("admin") || roles.includes(permission);

/** The permission a no-code section needs: `x.<api>:read`, or `:write` for a form. Null for anything else. */
export function sectionNeeds(section: LayoutNode): string | null {
  const api = section.props?.api;
  if (typeof api !== "string" || !api) return null;
  return `x.${api}:${section.component === "os.form" ? "write" : "read"}`;
}

function keep(sections: LayoutNode[], roles: readonly string[]): LayoutNode[] {
  const out: LayoutNode[] = [];
  for (const section of sections) {
    const needs = sectionNeeds(section);
    if (needs && !permits(roles, needs)) continue;
    if (!section.children?.length) {
      out.push(section);
      continue;
    }
    const children = keep(section.children, roles);
    if (children.length || needs) out.push({ ...section, children });
  }
  return out;
}

function trimNav(nodes: LayoutNode[], gone: Set<string>): LayoutNode[] {
  return nodes
    .map((node) => {
      const nav = node.nav ? trimNav(node.nav, gone) : undefined;
      const home = node.home && gone.has(node.home) ? nav?.find((entry) => entry.page)?.page : node.home;
      return { ...node, ...(nav ? { nav } : {}), ...(node.home ? { home } : {}) };
    })
    .filter((node) => {
      if (node.page && gone.has(node.page)) return false;
      const ledSomewhere = Boolean(node.page) || Boolean(node.home) || Boolean(node.nav?.length);
      const ledBefore = Boolean(node.page) || Boolean(node.home) || node.nav !== undefined;
      return ledSomewhere || !ledBefore;
    });
}

export function trimForAccess(layout: Layout, roles: readonly string[]): Layout {
  if (roles.includes("admin")) return layout;
  const gone = new Set<string>();
  const pages: Record<string, LayoutNode> = {};
  for (const [id, page] of Object.entries(layout.pages)) {
    const sections = page.sections ?? [];
    const kept = keep(sections, roles);
    if (sections.length && !kept.length) {
      gone.add(id);
      continue;
    }
    pages[id] = sections.length ? { ...page, sections: kept } : page;
  }
  if (!gone.size && Object.keys(pages).every((id) => pages[id] === layout.pages[id])) return layout;
  return { ...layout, pages, spaces: trimNav(layout.spaces, gone), global: trimNav(layout.global, gone) };
}
