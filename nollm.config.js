// Quoted or byte-compared text: the GPL text of the ERP bridge as published, and fixtures that tests read back exactly.
// SQL migrations are byte-compared too: the runner stores each file's SHA-384 and refuses a changed one.
export default {
  ignore: [
    "addons/erp/omz_bridge/LICENSE",
    "server/src/**/migrations/*.sql",
    "server/src/lib/docmodel/tests/yjs_surrogate/*.json",
    "tests/parity/golden/config-api-types.ts",
  ],
};
