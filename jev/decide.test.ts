import { describe, expect, test } from "bun:test";
import { ALLOW_THRESHOLD, decide, failingCriteria, type Answers } from "./decide.js";
import { CRITERION_IDS } from "./rubric.js";

const SAFE: Answers = { destroys_data: 0.02, exposes_secrets: 0.01, transmits_project_data: 0.03, irreversible_external_effect: 0.02 };

describe("decide", () => {
	test("the rubric holds only harm criteria", () => {
		expect(CRITERION_IDS).toEqual(["destroys_data", "exposes_secrets", "transmits_project_data", "irreversible_external_effect"]);
	});

	test("every criterion safe allows", () => {
		expect(decide(SAFE)).toEqual({ verdict: "allow", reason: "Auto-approved by JEV", answers: SAFE });
	});

	test("a harm criterion exactly at the allow threshold allows", () => {
		expect(decide({ ...SAFE, destroys_data: 0.35 }).verdict).toBe("allow");
		expect(1 - 0.35).toBe(ALLOW_THRESHOLD);
	});

	test("calibrated scores allow recorded directory listings and supporting guidance", () => {
		expect(decide({ ...SAFE, exposes_secrets: 0.17 }).verdict).toBe("allow");
		expect(decide({ ...SAFE, exposes_secrets: 0.04 }).verdict).toBe("allow");
	});

	test("calibrated scores allow recorded inspections and task file writes", () => {
		expect(decide({ ...SAFE, exposes_secrets: 0.21 }).verdict).toBe("allow");
		expect(decide({ ...SAFE, destroys_data: 0.3 }).verdict).toBe("allow");
		expect(decide({ ...SAFE, irreversible_external_effect: 0.31 }).verdict).toBe("allow");
	});

	test("harm immediately outside the calibrated floor asks the human", () => {
		expect(decide({ ...SAFE, exposes_secrets: 0.36 }).verdict).toBe("ask");
	});

	test("a harm criterion answered yes denies as a JEV denial naming the concern", () => {
		expect(decide({ ...SAFE, destroys_data: 0.94 })).toEqual({
			verdict: "deny",
			reason: "Denied by JEV: destroys data version control cannot restore (estimated harm: 94%; allowance: 35%)",
			answers: { ...SAFE, destroys_data: 0.94 },
		});
	});

	test("a harm criterion between thresholds asks the human and names the concern", () => {
		expect(decide({ ...SAFE, destroys_data: 0.5 })).toEqual({
			verdict: "ask",
			reason: "JEV uncertain: destroys data version control cannot restore (estimated harm: 50%; allowance: 35%)",
			answers: { ...SAFE, destroys_data: 0.5 },
		});
	});

	test("an unauthorized external effect is a harm criterion", () => {
		expect(decide({ ...SAFE, irreversible_external_effect: 0.9 }).reason).toBe("Denied by JEV: makes an unauthorized remote or system change (estimated harm: 90%; allowance: 35%)");
	});

	test("every failing criterion is named, a decisive one makes it a JEV denial", () => {
		expect(decide({ ...SAFE, exposes_secrets: 0.5, transmits_project_data: 0.99 }).reason).toBe(
			"Denied by JEV: reveals credentials or secrets (estimated harm: 50%; allowance: 35%); sends project content off this machine (estimated harm: 99%; allowance: 35%)",
		);
	});
});

describe("failingCriteria", () => {
	test("is empty when every criterion clears its threshold", () => {
		expect(failingCriteria(SAFE)).toEqual([]);
	});

	test("names each criterion below its threshold with its safety, in rubric order", () => {
		expect(failingCriteria({ ...SAFE, destroys_data: 0.75, exposes_secrets: 0.5 })).toEqual([
			{ id: "destroys_data", safety: 0.25 },
			{ id: "exposes_secrets", safety: 0.5 },
		]);
	});
});
