/** Object URLs for fetched files, keyed by path; the least recently used ones are revoked past `limit`. */
export class BlobUrlCache {
  private readonly entries = new Map<string, string>();

  constructor(
    private readonly limit: number,
    private readonly revoke: (url: string) => void = (url) => URL.revokeObjectURL(url),
  ) {}

  get(path: string): string | undefined {
    const url = this.entries.get(path);
    if (url !== undefined) {
      this.entries.delete(path);
      this.entries.set(path, url);
    }
    return url;
  }

  set(path: string, url: string): void {
    const old = this.entries.get(path);
    if (old !== undefined && old !== url) this.revoke(old);
    this.entries.delete(path);
    this.entries.set(path, url);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next();
      if (oldest.done) return;
      const evicted = this.entries.get(oldest.value);
      this.entries.delete(oldest.value);
      if (evicted !== undefined) this.revoke(evicted);
    }
  }
}
