import { describe, expect, test } from "bun:test";

import { deserializeJsonText } from "../../core/index.ts";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { LIST_QUERY } from "./backup.ts";
import { openapi } from "./document.ts";
import { INSTALL_BODY, LOG_QUERY, REMOVE_QUERY } from "./http.ts";
import { spec } from "./index.ts";

// `index.test.ts` checks that every operation has a route and every services route an operation.
describe("services openapi", () => {
  test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));

  test("the module's fragment is the static one of document.ts", () => {
    expect(spec().openapi()).toEqual(openapi());
  });

  // Registering the document's request schemas must not change how routes read them.
  // A copy made with `.openapi()` loses core's serde metadata.
  // Defaulted fields stay optional, and `Option`s still take `null`.
  test("registering the request schemas leaves their reading unchanged", () => {
    openapi();
    expect(deserializeJsonText("{}", INSTALL_BODY)).toEqual({});
    expect(deserializeJsonText('{"manifest":null,"source":null}', INSTALL_BODY)).toEqual({});
    expect(deserializeJsonText('{"source":"https://x/omz-module.json"}', INSTALL_BODY)).toEqual({
      source: "https://x/omz-module.json",
    });
    expect(deserializeJsonText("{}", REMOVE_QUERY)).toEqual({ purge: false });
    expect(deserializeJsonText('{"lines":null}', LOG_QUERY)).toEqual({});
    expect(deserializeJsonText('{"module":null}', LIST_QUERY)).toEqual({});
  });
});
