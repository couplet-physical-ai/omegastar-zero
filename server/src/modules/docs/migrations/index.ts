/** The docs migrations, versions 8000 to 8999, embedded in the binary. Their SQL is byte-identical to v0.2.5. */

import m8000 from "./8000_docs.sql" with { type: "text" };
import m8001 from "./8001_docs_access_levels.sql" with { type: "text" };
import m8002 from "./8002_docs_v1_rename.sql" with { type: "text" };
import m8003 from "./8003_docs_extensions.sql" with { type: "text" };
import m8010 from "./8010_docs_spaces_acl.sql" with { type: "text" };
import m8011 from "./8011_docs_pages.sql" with { type: "text" };
import m8012 from "./8012_docs_comments_mentions.sql" with { type: "text" };
import m8013 from "./8013_docs_labels_links.sql" with { type: "text" };
import m8014 from "./8014_docs_files.sql" with { type: "text" };
import m8015 from "./8015_docs_templates.sql" with { type: "text" };
import m8016 from "./8016_docs_versions.sql" with { type: "text" };
import m8017 from "./8017_docs_stars_watch_visits.sql" with { type: "text" };
import m8018 from "./8018_docs_access_requests.sql" with { type: "text" };
import m8019 from "./8019_docs_import_map.sql" with { type: "text" };
import m8020 from "./8020_docs_search_embeddings.sql" with { type: "text" };
import m8021 from "./8021_docs_unfurl_key.sql" with { type: "text" };
import m8022 from "./8022_docs_space_key.sql" with { type: "text" };
import m8023 from "./8023_docs_people_delete.sql" with { type: "text" };

import { Migrator } from "../../../core/index.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({
  "8000_docs.sql": m8000,
  "8001_docs_access_levels.sql": m8001,
  "8002_docs_v1_rename.sql": m8002,
  "8003_docs_extensions.sql": m8003,
  "8010_docs_spaces_acl.sql": m8010,
  "8011_docs_pages.sql": m8011,
  "8012_docs_comments_mentions.sql": m8012,
  "8013_docs_labels_links.sql": m8013,
  "8014_docs_files.sql": m8014,
  "8015_docs_templates.sql": m8015,
  "8016_docs_versions.sql": m8016,
  "8017_docs_stars_watch_visits.sql": m8017,
  "8018_docs_access_requests.sql": m8018,
  "8019_docs_import_map.sql": m8019,
  "8020_docs_search_embeddings.sql": m8020,
  "8021_docs_unfurl_key.sql": m8021,
  "8022_docs_space_key.sql": m8022,
  "8023_docs_people_delete.sql": m8023,
});
