// Measure the calling thread's CPU time with Linux `/proc/thread-self/schedstat`.
// This remains reliable under load and nicing. Fall back to wall time when schedstat is absent.
// Durations use milliseconds.
import { readFileSync } from "node:fs";

function threadNs(): bigint | undefined {
  try {
    const s = readFileSync("/proc/thread-self/schedstat", "utf8");
    const first = s.split(/\s+/)[0];
    return first === undefined || first === "" ? undefined : BigInt(first);
  } catch {
    return undefined;
  }
}

export class Clock {
  private readonly cpu: bigint | undefined;
  private readonly wallStart: number;

  private constructor() {
    this.cpu = threadNs();
    this.wallStart = performance.now();
  }

  static start(): Clock {
    return new Clock();
  }

  /** Wall time since start, in ms. */
  wall(): number {
    return performance.now() - this.wallStart;
  }

  /** CPU time within `cpuMs` and wall time within ten times that, so a change that blocks or sleeps still fails. */
  assertWithin(label: string, cpuMs: number): number {
    const took = this.elapsed();
    const wall = this.wall();
    if (!(took < cpuMs)) throw new Error(`${label}: ${took.toFixed(3)}ms CPU >= ${cpuMs}ms`);
    if (!(wall < cpuMs * 10)) throw new Error(`${label}: ${wall.toFixed(3)}ms wall >= ${cpuMs * 10}ms`);
    return took;
  }

  /** CPU time since start (wall time where the thread clock is missing), in ms. */
  elapsed(): number {
    const now = threadNs();
    if (this.cpu !== undefined && now !== undefined) {
      const d = now - this.cpu;
      return Number(d > 0n ? d : 0n) / 1e6;
    }
    return this.wall();
  }
}
