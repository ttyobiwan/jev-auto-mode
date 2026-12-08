import { describe, expect, test } from "bun:test";
import { createReferralLog } from "./referrals.js";

describe("createReferralLog", () => {
	test("returns the referrals of one session by tool call ID", () => {
		const log = createReferralLog();
		log.record("s1", "call-1", ["exposes_secrets"]);
		log.record("s2", "call-2", ["destroys_data"]);
		expect([...log.forSession("s1")]).toEqual([["call-1", ["exposes_secrets"]]]);
		expect(log.forSession("s3").size).toBe(0);
	});

	test("a call with several asks left to the human keeps the criteria of all of them, in rubric order", () => {
		const log = createReferralLog();
		log.record("s1", "call-1", ["irreversible_external_effect"]);
		log.record("s1", "call-1", ["exposes_secrets", "irreversible_external_effect"]);
		expect(log.forSession("s1").get("call-1")).toEqual(["exposes_secrets", "irreversible_external_effect"]);
	});

	test("forgets the oldest referral beyond its limit", () => {
		const log = createReferralLog(2);
		log.record("s1", "call-1", ["exposes_secrets"]);
		log.record("s1", "call-2", ["exposes_secrets"]);
		log.record("s1", "call-3", ["exposes_secrets"]);
		expect([...log.forSession("s1").keys()]).toEqual(["call-2", "call-3"]);
	});
});
