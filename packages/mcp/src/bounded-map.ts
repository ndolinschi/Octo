/** LRU map with optional TTL on entries (milliseconds since last touch). */
export class BoundedMap<K, V> {
  private readonly map = new Map<K, { value: V; lastActive: number }>();

  constructor(
    private readonly maxSize: number,
    private readonly idleTtlMs?: number,
  ) {}

  get(key: K): V | undefined {
    const e = this.map.get(key);
    if (!e) {
      return undefined;
    }
    if (this.idleTtlMs !== undefined && Date.now() - e.lastActive > this.idleTtlMs) {
      this.map.delete(key);
      return undefined;
    }
    e.lastActive = Date.now();
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, { value, lastActive: Date.now() });
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.map.delete(oldest);
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  get size(): number {
    return this.map.size;
  }

  entries(): IterableIterator<[K, V]> {
    const out: [K, V][] = [];
    for (const [k, e] of this.map) {
      if (this.idleTtlMs !== undefined && Date.now() - e.lastActive > this.idleTtlMs) {
        this.map.delete(k);
        continue;
      }
      out.push([k, e.value]);
    }
    return out.values();
  }

  sweepIdle(now = Date.now()): number {
    if (this.idleTtlMs === undefined) {
      return 0;
    }
    let removed = 0;
    for (const [k, e] of this.map) {
      if (now - e.lastActive > this.idleTtlMs) {
        this.map.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.map.clear();
  }
}

/** Fixed-capacity ring buffer (newest at end). */
export class RingBuffer<T> {
  private readonly buf: T[] = [];

  constructor(private readonly capacity: number) {}

  push(item: T): void {
    this.buf.push(item);
    while (this.buf.length > this.capacity) {
      this.buf.shift();
    }
  }

  toArray(): readonly T[] {
    return this.buf;
  }

  get length(): number {
    return this.buf.length;
  }
}
