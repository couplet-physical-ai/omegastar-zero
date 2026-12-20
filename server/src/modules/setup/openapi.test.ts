import { test } from "bun:test";

import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";

// testing.ts stands in for the modules other threads port; the code under test is imported after it.
await import("./testing.ts");
const { spec } = await import("./index.ts");

test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));
