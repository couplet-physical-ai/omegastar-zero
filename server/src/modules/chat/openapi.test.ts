import { test } from "bun:test";

import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { spec } from "./index.ts";

test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));
