import "../../platform/platform.css";
import "./builder.css";

import { navigate } from "../../platform/PlatformRoutes";
import { PageHeader, Tabs } from "../../ui";
import { ApiEditor } from "./ApiEditor";
import { ApisTab } from "./ApisTab";
import { LayoutTab } from "./LayoutTab";
import { PluginsTab } from "./PluginsTab";
import { RecordsView } from "./RecordsView";
import { parseRoute, routePath, usePathname } from "./route";

const TABS = [
  { id: "apis", label: "APIs" },
  { id: "layout", label: "Layout and pages" },
  { id: "plugins", label: "Plugins" },
] as const;

/** The no-code builder: config APIs and their records, the layout with its pages, and plugins. Admins only. */
export default function Builder() {
  const route = parseRoute(usePathname());
  let body;
  if (route.tab === "layout") body = <LayoutTab />;
  else if (route.tab === "plugins") body = <PluginsTab />;
  else if ("records" in route) body = <RecordsView slug={route.api} name={route.records} />;
  else if ("api" in route) body = <ApiEditor slug={route.api} />;
  else body = <ApisTab />;
  return (
    <section className="bd">
      <PageHeader title="Builder" />
      <Tabs label="Builder" value={route.tab} onChange={(tab) => navigate(routePath(parseRoute(`/builder/${tab}`)))} tabs={TABS} />
      <div className="bd-body">{body}</div>
    </section>
  );
}
