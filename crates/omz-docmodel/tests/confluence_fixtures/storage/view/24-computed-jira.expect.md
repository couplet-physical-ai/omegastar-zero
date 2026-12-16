# 24-computed-jira (view fixture)

- Single issue `jira` (`key` WID-101) → issue link (as in `10-status-jira`): checked, its key counts.
- Table `jira` (`jqlQuery`) → its rendered rows are computed output (`data-macro-name="jira"`, the 2nd jira of the
  page = the table form in storage): left out of recall, counted `computed_not_migrated` `jira`.
- Recall over the rest = 1.0.
