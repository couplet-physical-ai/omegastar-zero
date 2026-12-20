// "Turn X on" for a module an admin turned off in module settings: the same switch module settings flips.
// Kept out of the kit's index so the kit does not load the session and the platform layout.
import { useState } from "react";

import { ApiError, api } from "../api/client";
import { refreshPlatform } from "../platform/nav";
import { useSession } from "../shell/session";
import { useToast } from "./feedback";
import type { StateAction } from "./states";

/** The admin's action on a page whose module is turned off: turns module `id` on and reads the modules again. */
export function useTurnModuleOn(id: string, name: string): StateAction {
  const { reloadModules } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const turnOn = async () => {
    setBusy(true);
    try {
      await api.patch(`/api/modules/${encodeURIComponent(id)}`, { enabled: true });
      await Promise.all([reloadModules(), refreshPlatform()]);
      toast({ message: `${name} turned on`, tone: "ok" });
    } catch (failure) {
      toast({ message: `Could not turn ${name} on`, hint: failure instanceof ApiError ? failure.hint || failure.message : String(failure), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return { label: `Turn ${name} on`, busy, onClick: () => void turnOn() };
}
