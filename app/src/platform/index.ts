// The no-code platform on the client: layout runtime, platform pages, the plugin host and its SDK.
import "./platform.css";

export * from "./types";
export * as platformApi from "./api";
export { usePlatformNav, usePlatform, refreshPlatform, spacesOf, type PlatformNavItem, type PlatformSpace } from "./nav";
export { PlatformRoutes, isPlatformPath, parsePagePath, navigate, ensureHost } from "./PlatformRoutes";
export { resolve, parseAddress, pluginOverlays, inputOverlays, audienceMatches, describeAudience } from "./layout";
export { createHost, installHost, getHost, pagePath, samePage, SDK_VERSION, type HostV1, type Actor, type Navigator } from "./sdk";
export { RecordTable } from "./views/RecordTable";
export { RecordForm } from "./views/RecordForm";
