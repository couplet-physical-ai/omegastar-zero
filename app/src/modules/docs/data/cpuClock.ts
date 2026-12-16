// Test-only clock for time bounds: this thread's CPU time, which a loaded or niced box does not stretch. Callers also
// keep a wall-clock ceiling of WALL_SLACK times the CPU budget, so a change that blocks (waits, sleeps) still fails.

export const WALL_SLACK = 10;

type Usage = { user: number; system: number };
const proc = process as unknown as { threadCpuUsage?: () => Usage; cpuUsage: () => Usage };

/** CPU milliseconds used so far by this thread (by the process where Node has no per-thread figure). */
export function cpuMs(): number {
  const u = proc.threadCpuUsage ? proc.threadCpuUsage() : proc.cpuUsage();
  return (u.user + u.system) / 1000;
}

export interface Timed<T> {
  value: T;
  cpu: number;
  wall: number;
}

/** Runs `fn` once and reports its CPU and wall milliseconds. */
export function timed<T>(fn: () => T): Timed<T> {
  const c0 = cpuMs();
  const w0 = performance.now();
  const value = fn();
  return { value, cpu: cpuMs() - c0, wall: performance.now() - w0 };
}
