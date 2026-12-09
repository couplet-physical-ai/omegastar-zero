import { Button, EmptyState } from "../../ui";
import { useRouter } from "../../shell/router";
import { History } from "./History";
import { Home } from "./Home";
import { PageScreen } from "./PageScreen";
import { Search } from "./Search";
import { SpaceView } from "./SpaceView";
import { Trash } from "./Trash";
import "./docs.css";

export default function DocsModule() {
  const { path, navigate } = useRouter();
  if (path === "/docs" || path === "/docs/") return <Home />;
  if (path === "/docs/search" || path.startsWith("/docs/search/")) {
    const fromPath = path.slice("/docs/search/".length);
    const query = fromPath ? decodeURIComponent(fromPath) : new URLSearchParams(window.location.search).get("q") ?? "";
    return <Search key={query} initialQuery={query} />;
  }
  if (path === "/docs/trash") return <Trash />;
  const history = path.match(/^\/docs\/pages\/([^/]+)\/history$/);
  if (history?.[1]) return <History key={history[1]} pageId={decodeURIComponent(history[1])} />;
  const page = path.match(/^\/docs\/pages\/([^/]+)$/);
  if (page?.[1]) return <PageScreen key={page[1]} pageId={decodeURIComponent(page[1])} />;
  const space = path.match(/^\/docs\/spaces\/([^/]+)$/);
  if (space?.[1]) return <SpaceView key={space[1]} spaceKey={decodeURIComponent(space[1])} />;
  return <section className="docs-module"><EmptyState title="Page not found" body="This Docs address does not match a space or page." action={<Button onClick={() => navigate("/docs")}>Back to Docs</Button>} /></section>;
}
