// Quoted or byte-compared text: the GPL text of the ERP bridge as published, fixtures that tests read back exactly,
// and proptest regression seeds.
export default {
  ignore: [
    "addons/erp/omz_bridge/LICENSE",
    "crates/omz-docmodel/tests/yjs_surrogate/*.json",
    "crates/omz-docmodel/proptest-regressions/",
    "tests/parity/golden/config-api-types.ts",
  ],
};
