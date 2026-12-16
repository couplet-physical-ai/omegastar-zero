// Small platform facts the editor reads (shortcut labels).

type Nav = Pick<Navigator, "platform" | "userAgent"> & { userAgentData?: { platform?: string } };

/** The OS as the browser reports it: userAgentData's platform ("macOS"), else navigator.platform, else the user agent. */
export function platformName(nav: Nav | undefined = typeof navigator === "undefined" ? undefined : navigator): string {
  return nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "";
}

/** True on macOS, an iPhone or an iPad (app or browser): Command is the modifier, ⌘ the label. */
export const isMac = (nav?: Nav): boolean => /mac|iphone|ipad|^ios$/i.test(platformName(nav));
