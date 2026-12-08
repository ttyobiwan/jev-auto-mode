/** A map that evicts its least recently set entry when it would exceed `limit` entries. */
export class BoundedMap<K, V> {
	readonly #entries = new Map<K, V>();

	constructor(readonly limit: number) {}

	get size(): number {
		return this.#entries.size;
	}

	get(key: K): V | undefined {
		return this.#entries.get(key);
	}

	set(key: K, value: V): void {
		this.#entries.delete(key);
		this.#entries.set(key, value);
		if (this.#entries.size > this.limit) this.#entries.delete(this.#entries.keys().next().value as K);
	}

	delete(key: K): void {
		this.#entries.delete(key);
	}

	entries(): IterableIterator<[K, V]> {
		return this.#entries.entries();
	}
}
