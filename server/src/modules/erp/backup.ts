// The ERP as an engine of the `services.*` admin operations.
// `services.logs` reads the backend's log, and `services.backup` and `services.restore` keep the books
// (MariaDB) and their files as one archive.

import type { AppState } from "../../core/index.ts";
import type { engines } from "../services/index.ts";
import { within } from "./cancel.ts";
import * as engine from "./engine.ts";
import { ID } from "./index.ts";
import { Place } from "./service.ts";

// The ERP, registered with the `services.*` operations at start.
export class Erp implements engines.Engine, engines.OwnBackup {
  id(): string {
    return ID;
  }

  async stop(state: AppState): Promise<void> {
    await engine.setEnabled(state, "Off");
  }

  /**
   * Starts the ERP and waits until it answers. `signal` is the caller's request: the start's commands and waits
   * stop when it goes away, as dropping the Rust future did.
   */
  async start(state: AppState, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const { signal } = options;
    if (signal === undefined) {
      await engine.setEnabled(state, "On");
      return;
    }
    await within(signal, () => engine.setEnabled(state, "On"));
  }

  /** The backend's last `lines` lines; `signal` stops the read when the caller goes away. */
  async logs(state: AppState, lines: number, options: { signal?: AbortSignal | undefined } = {}): Promise<string> {
    return new Place(state.config()).logs("backend", lines, { signal: options.signal });
  }

  ownBackup(): engines.OwnBackup | null {
    return this;
  }

  backup(state: AppState, file: string): Promise<void> {
    return engine.archive(state, file);
  }

  restore(state: AppState, file: string): Promise<void> {
    return engine.restore(state, file);
  }
}

export const ERP: Erp = new Erp();
