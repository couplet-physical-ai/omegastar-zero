// The SVG lucide-react renders, for the icons in views/icons.ts: same attributes in the same order, aria-hidden
// unless the caller labels it. No context, no stroke options: the static views use only size and aria-*.
import { createElement, type SVGProps } from "react";

export type IconProps = Omit<SVGProps<SVGSVGElement>, "ref"> & { size?: number | string };
/** A path's `d` (most shapes), or [tag, attrs] for the rest (dev/icons.mjs writes them). */
type Shape = string | [string, Record<string, string>];

const labelled = (p: object) => Object.keys(p).some((k) => k.startsWith("aria-") || k === "role" || k === "title");

export function icon(cls: string, shapes: Shape[]) {
  return function Icon({ size = 24, className, children, ...rest }: IconProps) {
    const svg = {
      xmlns: "http://www.w3.org/2000/svg",
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      className: className ? `${cls} ${className}` : cls,
      ...(children || labelled(rest) ? {} : { "aria-hidden": "true" }),
      ...rest,
    } as const;
    return createElement("svg", svg, ...shapes.map((x) => (typeof x === "string" ? createElement("path", { d: x }) : createElement(x[0], x[1]))), children);
  };
}
