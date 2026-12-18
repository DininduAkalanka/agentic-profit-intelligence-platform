/** Price pages computed from approved invoices, kept per workspace while nothing they read has changed.
 * The key holds the workspace and its price marker, which the database replaces in the same transaction as any change
 * to revisions, lines, alert decisions, suppliers or products. A page is therefore reused only for the exact data it
 * was computed from. Entries also expire after a few minutes and the oldest are dropped first, to bound memory.
 * This copy is private to one API process and is never shared with another workspace. */
export class PriceCache<T> {
  readonly #entries = new Map<string, { value: T; at: number }>();

  constructor(private readonly limit = 200, private readonly maxAgeMs = 5 * 60_000, private readonly now = () => Date.now()) {}

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    if (this.now() - entry.at > this.maxAgeMs) return undefined;
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T) {
    this.#entries.delete(key);
    this.#entries.set(key, { value, at: this.now() });
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.limit) break;
      this.#entries.delete(oldest);
    }
  }

  get size() { return this.#entries.size; }
}
