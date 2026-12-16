// @vitest-environment jsdom
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as lucide from "lucide-react";
import * as own from "./icons";

const CASES: Record<string, unknown>[] = [{}, { size: 12 }, { size: 15, "aria-hidden": "true" }, { size: 14, className: "x" }, { "aria-label": "Lock" }];

describe("views/icons", () => {
  it("renders exactly what lucide-react renders, for every icon and the props the views use", () => {
    for (const [name, Own] of Object.entries(own)) {
      const Lucide = (lucide as unknown as Record<string, ComponentType>)[name];
      expect(Lucide, name).toBeTruthy();
      for (const props of CASES) {
        expect(renderToStaticMarkup(createElement(Own as ComponentType, props)), `${name} ${JSON.stringify(props)}`).toBe(
          renderToStaticMarkup(createElement(Lucide!, props)),
        );
      }
    }
  });
});
