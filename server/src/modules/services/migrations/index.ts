/// The service host's migrations, versions 11000 to 11999, embedded in the binary.

import services from "./11000_services.sql" with { type: "text" };
import eventsPosition from "./11001_services_events_position.sql" with { type: "text" };

import { Migrator } from "../../../core/index.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({
  "11000_services.sql": services,
  "11001_services_events_position.sql": eventsPosition,
});
