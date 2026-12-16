# View fixtures (storage + rendered `view.html`)

Same rules as `../README.md` (synthetic, the "Zorblax" sentinel only in body text and free-text values).
Each `NN-name.xhtml` has a `NN-name.view.html` (what Confluence's `export_view` renders) and a `NN-name.expect.md`.
They test the reference text of the fidelity gate: computed macros (`data/computed-macros.txt`) are segmented out of `view.html` by `data-macro-name` or by root class (a real `export_view` carries no macro name); include / excerpt-include are checked against their target;
`26` tests the converter's static copies of dynamic macros.

They live in this subdirectory, not next to `00`-`22`, because `crates/omegastar-docmodel/tests/confluence.rs` asserts exactly 23 fixture families in `../` (a docmodel change moves them up).
`26-snapshots` follows the markup of a real export's `view.html` (classes, no `data-macro-name`);
`data-macro-name` segmentation stays UNVERIFIED.

| File | Covers |
|---|---|
| `23-computed-children` | `children` output excluded, `computed_not_migrated` counted |
| `24-computed-jira` | single-issue `jira` checked, table `jira` excluded |
| `25-include` | `excerpt-include` of `../09-excerpt-include`: checked against the target excerpt |
| `26-snapshots` | `recently-updated`, `blog-posts` (empty state), `contributors`, `contentbylabel`, `listlabels` copied from the view; `livesearch` dropped; `toc` output found by class; `time`; page-relative link |
