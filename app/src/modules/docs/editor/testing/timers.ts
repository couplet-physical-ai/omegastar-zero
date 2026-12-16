// What editor code starts must end with its editor: timers (setTimeout, setInterval, requestAnimationFrame,
// requestIdleCallback), listeners on the page (window, document) and on Yjs/awareness objects the host owns, and DOM
// observers. setup.ts fails a test file when any is still live at its end. Module state is per file (isolated).
type Fn = (...args: never[]) => unknown;
type Rec = Record<string, Fn>;

const live = new Map<unknown, string>();
let started = 0;
const track = (key: unknown, what: string) => void (live.set(key, what), (started += 1));
/** Editor source: not test-only code (*.test.*, testing/, dev/, a testkit). Fixed here; no test can widen it. */
const OURS = /src[\\/]modules[\\/]docs[\\/]editor[\\/](?!testing[\\/]|dev[\\/])[^\s)?]*?(?<!\.test|testkit)\.tsx?(?:\?[^:\s)]*)?:\d+/;

/** The frame that called the wrapped function, when it is editor code (`depth`: frames inside this file). */
function callerOf(depth = 3): string | null {
  const line = (new Error().stack ?? "").split("\n")[depth];
  const m = line ? OURS.exec(line) : null;
  return m ? m[0].replace(/\?[^:]*/, "") : null;
}

function wrapTimer(start: string, stop: string): void {
  const g = globalThis as unknown as Rec;
  const set = g[start];
  const clear = g[stop];
  if (typeof set !== "function" || typeof clear !== "function") return;
  g[start] = function (this: unknown, fn: unknown, ...rest: unknown[]) {
    const at = callerOf();
    let id: unknown;
    const once = start !== "setInterval";
    const run = typeof fn === "function" ? (...a: unknown[]) => (once && live.delete(id), (fn as Fn)(...(a as never[]))) : fn;
    id = (set as (...a: unknown[]) => unknown).call(this, run, ...rest);
    if (at) track(id, `${at} ${start}`);
    return id;
  } as Fn;
  g[stop] = function (this: unknown, id: unknown) {
    live.delete(id);
    return (clear as (...a: unknown[]) => unknown).call(this, id);
  } as Fn;
}

/** A listener's identity: target, function, event and capture. */
const keys = new WeakMap<object, Map<unknown, Map<string, object>>>();
function keyOf(target: object, type: string, fn: unknown, capture: boolean): object {
  const byFn = keys.get(target) ?? new Map<unknown, Map<string, object>>();
  keys.set(target, byFn);
  const byType = byFn.get(fn) ?? new Map<string, object>();
  byFn.set(fn, byType);
  const k = `${type}|${capture}`;
  const key = byType.get(k) ?? {};
  byType.set(k, key);
  return key;
}

const capture = (o: unknown) => (typeof o === "boolean" ? o : !!(o as { capture?: boolean } | undefined)?.capture);

function wrapListeners(proto: Rec, add: string, remove: string, watched: (t: unknown) => boolean, what: string): void {
  const on = proto[add];
  const off = proto[remove];
  if (typeof on !== "function" || typeof off !== "function") return;
  // A bare global call (`addEventListener(...)` in a module) has no `this`: the browser means the window.
  proto[add] = function (this: object | undefined, type: string, fn: unknown, opts?: unknown) {
    const self = this ?? globalThis;
    const at = watched(self) ? callerOf() : null;
    if (at && fn) track(keyOf(self, type, fn, capture(opts)), `${at} ${what} "${type}"`);
    return (on as (...a: unknown[]) => unknown).call(self, type, fn, opts);
  } as Fn;
  proto[remove] = function (this: object | undefined, type: string, fn: unknown, opts?: unknown) {
    const self = this ?? globalThis;
    if (fn) live.delete(keyOf(self, type, fn, capture(opts)));
    return (off as (...a: unknown[]) => unknown).call(self, type, fn, opts);
  } as Fn;
}

/** Yjs `observe(fn)` / `unobserve(fn)` on a shared type the host's doc owns. */
function wrapObserve(proto: Rec, add: string, remove: string): void {
  const on = proto[add];
  const off = proto[remove];
  if (typeof on !== "function" || typeof off !== "function") return;
  proto[add] = function (this: object, fn: unknown) {
    const at = callerOf();
    if (at) track(keyOf(this, add, fn, false), `${at} Yjs ${add}`);
    return (on as (...a: unknown[]) => unknown).call(this, fn);
  } as Fn;
  proto[remove] = function (this: object, fn: unknown) {
    live.delete(keyOf(this, add, fn, false));
    return (off as (...a: unknown[]) => unknown).call(this, fn);
  } as Fn;
}

/** DOM observers editor code made: live from `observe` until `disconnect`. */
function wrapObserver(name: string): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const Base = g[name] as (new (...a: unknown[]) => object) | undefined;
  if (typeof Base !== "function") return;
  const proto = Base.prototype as Rec;
  const { observe, disconnect } = proto;
  const made = new WeakMap<object, string>();
  g[name] = class extends Base {
    constructor(...a: unknown[]) {
      super(...a);
      const at = callerOf();
      if (at) made.set(this, `${at} ${name}`);
    }
  };
  proto.observe = function (this: object, ...a: unknown[]) {
    const at = made.get(this);
    if (at) track(this, at);
    return (observe as (...x: unknown[]) => unknown).apply(this, a);
  } as Fn;
  proto.disconnect = function (this: object) {
    live.delete(this);
    return (disconnect as () => unknown).call(this);
  } as Fn;
}

const isPage = (t: unknown) => typeof document !== "undefined" && (t === window || t === document || t === document.documentElement || t === document.body);

/** Starts tracking; `observables` are lib0's Observable prototypes (Y.Doc, Awareness) and Yjs' type prototype. */
export function trackLifetimes(observables: { on: Rec[]; types: Rec[] }): void {
  for (const [start, stop] of [["setTimeout", "clearTimeout"], ["setInterval", "clearInterval"], ["requestAnimationFrame", "cancelAnimationFrame"], ["requestIdleCallback", "cancelIdleCallback"]]) wrapTimer(start!, stop!);
  wrapListeners(EventTarget.prototype as unknown as Rec, "addEventListener", "removeEventListener", isPage, "page listener");
  // The test window is the global object, with its own (wrapped) addEventListener.
  if (Object.hasOwn(globalThis, "addEventListener")) wrapListeners(globalThis as unknown as Rec, "addEventListener", "removeEventListener", isPage, "page listener");
  for (const p of observables.on) wrapListeners(p, "on", "off", () => true, "Yjs/awareness listener");
  for (const p of observables.types) {
    wrapObserve(p, "observe", "unobserve");
    wrapObserve(p, "observeDeep", "unobserveDeep");
  }
  for (const name of ["MutationObserver", "ResizeObserver", "IntersectionObserver"]) wrapObserver(name);
}

/** How many timers, listeners and observers editor code started in this file. */
export const startedCount = () => started;

/** What editor code started and has not ended, by the line that started it. Read-only: nothing can clear it. */
export function liveLifetimes(): string[] {
  return [...new Set(live.values())].toSorted();
}
