import { useEffect, useState } from "react";
import { useSession } from "../../shell/session";
import { canManageSpace, canWriteSpace } from "./access";
import { docsApi } from "./api";
import type { Space, SpaceAccess } from "./types";

/** The access list of a space and what the signed-in person may do there. */
export function useSpaceAccess(space: Space | null) {
  const { me } = useSession();
  const [loaded, setLoaded] = useState<{ key: string; access: SpaceAccess | null } | null>(null);
  const key = space?.key ?? "";
  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    docsApi.access(key).then(
      (access) => live && setLoaded({ key, access }),
      () => live && setLoaded({ key, access: null }),
    );
    return () => {
      live = false;
    };
  }, [key]);
  const access = loaded?.key === key ? loaded.access : null;
  return {
    access,
    setAccess: (next: SpaceAccess) => setLoaded({ key, access: next }),
    canWrite: space ? canWriteSpace(me, space, access) : false,
    canManage: space ? canManageSpace(me, space) : false,
  };
}
