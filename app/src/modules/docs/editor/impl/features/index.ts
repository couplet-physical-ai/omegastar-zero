// Every editor feature, in mount order. Adding one = a folder + one line here.
import type { Feature } from "./types";
import { feature as format } from "./format";
import { feature as blocks } from "./blocks";
import { feature as slash } from "./slash";
import { feature as inline } from "./inline";
import { feature as rich } from "./rich";
import { feature as tables } from "./tables";
import { feature as media } from "./media";
import { feature as recover } from "./recover";

export const FEATURES: Feature[] = [format, blocks, slash, inline, rich, tables, media, recover];
export type { Feature, FeatureCtx, FeatureUi, OverlayProps } from "./types";
