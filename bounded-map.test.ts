import { describe, expect, test } from "bun:test";
import { BoundedMap } from "./bounded-map.js";

describe("BoundedMap", () => {
	test("evicts the least recently set entry beyond its limit", () => {
		const map = new BoundedMap<string, number>(2);
		map.set("a", 1);
		map.set("b", 2);
		map.set("a", 3);
		map.set("c", 4);
		expect([...map.entries()]).toEqual([["a", 3], ["c", 4]]);
		expect(map.get("b")).toBeUndefined();
		expect(map.size).toBe(2);
	});

	test("deletes entries", () => {
		const map = new BoundedMap<string, number>(2);
		map.set("a", 1);
		map.delete("a");
		expect(map.size).toBe(0);
	});
});
