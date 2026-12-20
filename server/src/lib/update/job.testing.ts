//! The job the tests share (Rust's `job::tests::job`).

import {
  nowTimestamp,
} from "../../core/index.ts";
import { Job } from "./job.ts";

/// A job switching `root`'s 0.2.4 release to 0.2.5, restarting.
export function job(root: string): Job {
  return new Job({
    id: "job-1",
    from: { version: "0.2.4", dir: `${root}/versions/0.2.4+aaaaaaaa` },
    to: { version: "0.2.5", dir: `${root}/versions/0.2.5+bbbbbbbb` },
    previous: null,
    root,
    unit: "omegastar-zero.service",
    base: "https://127.0.0.1:7443",
    fingerprint: "ab".repeat(32),
    requester: { kind: "user", person: "0193e8b0-0000-7000-8000-000000000001" },
    started_at: nowTimestamp(),
    phase: "restarting",
    detail: "",
    outcome: null,
    finished_at: null,
    health_secs: 120,
    recorded: false,
  });
}
