// What every Drive screen shares: the drives the person is in, the hand-overs they received and what they may do.
// A version goes up whenever something changed here or on the server, so open screens load again.
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { useLoad } from "../../shell/useLoad";
import { useMedia } from "../../shell/useMedia";
import { driveApi, screensUp, takeEarly } from "./api";
import type { DriveChange, DriveHandover, DriveSpace } from "./types";

/** Live events arriving close together reload once. */
export const EVENT_SETTLE_MS = 300;

export interface DriveContextValue {
  drives: readonly DriveSpace[];
  /** The person's own drive, once the drive list answered. */
  personal: DriveSpace | null;
  handovers: readonly DriveHandover[];
  /** Bumps on every change; screens put it in their load keys. */
  version: number;
  /** Call after a change made here, so every open screen and the drive list reload. */
  changed: () => void;
  can: { write: boolean; sharePublic: boolean; admin: boolean };
  /** The phone layout: one column, bottom sheets for actions. */
  phone: boolean;
}

const NONE: DriveSpace[] = [];
const NO_HANDOVERS: DriveHandover[] = [];

export const DriveContext = createContext<DriveContextValue | null>(null);

export function useDrive(): DriveContextValue {
  const value = useContext(DriveContext);
  if (!value) throw new Error("useDrive outside the Drive page");
  return value;
}

/** The drive with `id` (`personal` for the person's own), if they are in it. */
export function findDrive(drives: readonly DriveSpace[], id: string): DriveSpace | undefined {
  if (id === "personal") return drives.find((drive) => drive.kind === "personal");
  return drives.find((drive) => drive.id === id);
}

/** Whether `id` names the person's own drive, by the word or by its id. */
export const isPersonal = (personal: DriveSpace | null, id: string): boolean => id === "personal" || (personal !== null && personal.id === id);

export function DriveProvider({ children, permissions }: { children: ReactNode; permissions: DriveContextValue["can"] }) {
  const [version, setVersion] = useState(0);
  const phone = useMedia("(max-width: 640px)");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const changed = useCallback(() => setVersion((n) => n + 1), []);
  // From here on, Drive's screens read for themselves.
  useEffect(() => screensUp(), []);

  const drivesLoaded = useLoad(() => takeEarly("drives", () => driveApi.drives()), `drives/${version}`);
  const handoversLoaded = useLoad(() => takeEarly("handovers", () => driveApi.handovers()), `handovers/${version}`);
  const drives = useMemo(() => (drivesLoaded.data?.items ?? NONE).map((drive) => (drive.kind === "personal" ? { ...drive, name: "My drive" } : drive)), [drivesLoaded.data]);
  const handovers = handoversLoaded.data?.items ?? NO_HANDOVERS;

  useEffect(() => {
    const stop = driveApi.events((data) => {
      if (typeof data !== "object" || data === null || !("kind" in (data as DriveChange))) return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setVersion((n) => n + 1), EVENT_SETTLE_MS);
    });
    return () => {
      stop();
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const value = useMemo<DriveContextValue>(
    () => ({ drives, personal: drives.find((drive) => drive.kind === "personal") ?? null, handovers, version, changed, can: permissions, phone }),
    [drives, handovers, version, changed, permissions, phone],
  );
  return <DriveContext.Provider value={value}>{children}</DriveContext.Provider>;
}
