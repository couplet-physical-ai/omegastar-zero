export type SignRoute =
  | { view: "documents" }
  | { view: "waiting" }
  | { view: "document"; id: string }
  | { view: "document-edit"; id: string }
  | { view: "templates" }
  | { view: "template"; id: string }
  | { view: "template-edit"; id: string }
  | { view: "admin" }
  | { view: "ndas" }
  | { view: "nda"; kind: "nda" | "mnda" }
  | { view: "unknown" };

export const SIGN_PATH = "/sign";

/** Reads an app path under `/sign` (contract/sign.md, "App routes"). */
export function parseRoute(path: string): SignRoute {
  const parts = path.replace(/^\/sign\/?/, "").split("/").filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  const [section, id, sub] = parts;
  if (!section) return { view: "documents" };
  if (section === "admin" && !id) return { view: "admin" };
  if (section === "waiting" && !id) return { view: "waiting" };
  if (section === "nda") {
    if (!id) return { view: "ndas" };
    if ((id === "nda" || id === "mnda") && !sub) return { view: "nda", kind: id };
  }
  if (section === "documents" || section === "templates") {
    const docs = section === "documents";
    if (!id) return docs ? { view: "documents" } : { view: "templates" };
    if (!sub) return docs ? { view: "document", id } : { view: "template", id };
    if (sub === "edit" && parts.length === 3) return docs ? { view: "document-edit", id } : { view: "template-edit", id };
  }
  return { view: "unknown" };
}

const enc = encodeURIComponent;

export const paths = {
  documents: () => SIGN_PATH,
  document: (id: string) => `${SIGN_PATH}/documents/${enc(id)}`,
  documentEdit: (id: string) => `${SIGN_PATH}/documents/${enc(id)}/edit`,
  templates: () => `${SIGN_PATH}/templates`,
  template: (id: string) => `${SIGN_PATH}/templates/${enc(id)}`,
  templateEdit: (id: string) => `${SIGN_PATH}/templates/${enc(id)}/edit`,
  admin: () => `${SIGN_PATH}/admin`,
  waiting: () => `${SIGN_PATH}/waiting`,
  ndas: () => `${SIGN_PATH}/nda`,
  nda: (kind: "nda" | "mnda") => `${SIGN_PATH}/nda/${kind}`,
};

/** Which top section a route belongs to. */
export function sectionOf(route: SignRoute): "documents" | "waiting" | "templates" | "ndas" | "admin" {
  if (route.view === "waiting") return "waiting";
  if (route.view === "templates" || route.view === "template" || route.view === "template-edit") return "templates";
  if (route.view === "ndas" || route.view === "nda") return "ndas";
  if (route.view === "admin") return "admin";
  return "documents";
}
