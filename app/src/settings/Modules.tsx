import { useState } from "react";

import { api } from "../api/client";
import { modules as registry } from "../modules/registry";
import { REQUIRED_MODULES, type ServerModule, moduleIcon } from "../shell/nav";
import { useSession } from "../shell/session";
import { Button, EmptyState, Icon, List, ListItem, Spinner, StatusDot, Switch, useToast } from "../ui";

const describe = (module: ServerModule): string => {
  if (module.id === "platform") return "Custom data, APIs and layout";
  if (module.id === "mcp") return "Agent access over MCP at /mcp";
  return registry.some((entry) => entry.id === module.id) ? "Built in" : "Plugin";
};

export function Modules() {
  const { modules, reloadModules } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  if (!modules) {
    return (
      <EmptyState
        icon="grid"
        title="Loading modules"
        body={<Spinner />}
        action={<Button onClick={() => void reloadModules().catch(() => undefined)}>Reload</Button>}
      />
    );
  }
  const toggle = async (module: ServerModule, enabled: boolean) => {
    setBusy(module.id);
    try {
      await api.patch(`/api/modules/${encodeURIComponent(module.id)}`, { enabled });
      await reloadModules();
      toast({ message: `${module.name} turned ${enabled ? "on" : "off"}`, tone: "ok" });
    } catch (failure) {
      toast({ message: `Could not change ${module.name}`, hint: failure instanceof Error ? failure.message : "", tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  return (
    <List label="Modules">
      {modules
        .filter((module) => module.id !== "setup")
        .map((module) => {
          const required = REQUIRED_MODULES.has(module.id);
          return (
            <ListItem
              key={module.id}
              leading={<Icon name={moduleIcon(module.id)} size={18} />}
              title={module.name}
              meta={required ? "Required" : describe(module)}
              trailing={
                <span className="settings__toggle">
                  <StatusDot tone={module.enabled ? "ok" : "neutral"} label={module.enabled ? "On" : "Off"} />
                  <Switch
                    checked={module.enabled}
                    label={`${module.name} enabled`}
                    disabled={required || busy === module.id}
                    onChange={(on) => void toggle(module, on)}
                  />
                </span>
              }
            />
          );
        })}
    </List>
  );
}
