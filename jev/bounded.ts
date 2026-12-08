/** A deep copy with every string longer than `limit` cut to its head and tail around a marker. */
export function bounded<T>(value: T, limit: number): T {
	if (typeof value === "string") {
		if (value.length <= limit) return value;
		const head = Math.ceil(limit / 2);
		const tail = limit - head;
		return `${value.slice(0, head)}…[${value.length - limit} characters truncated]…${value.slice(value.length - tail)}` as T;
	}
	if (Array.isArray(value)) return value.map((item) => bounded(item, limit)) as T;
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, bounded(item, limit)])) as T;
	}
	return value;
}
