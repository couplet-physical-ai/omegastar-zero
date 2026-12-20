// Test helper: happy-dom never loads images, so this `Image` answers from a set of people who have a photo.
import { vi } from "vitest";

/// Ids of the people whose photo loads; the rest answer as a missing photo.
export const PHOTOS = new Set<string>();

class FakeImage extends EventTarget {
  set src(value: string) {
    const id = /\/people\/([^/?]+)\/photo/.exec(value)?.[1] ?? "";
    queueMicrotask(() => this.dispatchEvent(new Event(PHOTOS.has(id) ? "load" : "error")));
  }
}

export function fakeImages(): void {
  PHOTOS.clear();
  vi.stubGlobal("Image", FakeImage);
}
