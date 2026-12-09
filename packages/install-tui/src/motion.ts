/**
 * Smooth bars without fake motion: a shown value only ever eases toward the latest real value, and stops once it
 * gets there. Nothing here moves on its own.
 */

const TIME_CONSTANT = 0.22;
const SETTLED = 0.0005;

interface Tween {
  shown: number;
  target: number;
}

export class Tweens {
  private readonly values = new Map<string, Tween>();

  /** A drop (a retried step) jumps at once: easing backwards would show progress that did not happen. */
  target(key: string, value: number): void {
    const tween = this.values.get(key);
    if (!tween || value < tween.shown) this.values.set(key, { shown: value, target: value });
    else tween.target = value;
  }

  /** The value to draw for `key` now. */
  shown(key: string, fallback = 0): number {
    return this.values.get(key)?.shown ?? fallback;
  }

  /** Moves every value `dt` seconds closer to its target. */
  step(dt: number): void {
    const k = 1 - Math.exp(-Math.max(0, dt) / TIME_CONSTANT);
    for (const tween of this.values.values()) {
      const next = tween.shown + (tween.target - tween.shown) * k;
      tween.shown = Math.abs(tween.target - next) < SETTLED ? tween.target : next;
    }
  }

  /** Whether any value is still on its way to its target. */
  moving(): boolean {
    for (const tween of this.values.values()) if (tween.shown !== tween.target) return true;
    return false;
  }

  /** Forgets every key not in `keep`. */
  retain(keep: ReadonlySet<string>): void {
    for (const key of this.values.keys()) if (!keep.has(key)) this.values.delete(key);
  }
}
