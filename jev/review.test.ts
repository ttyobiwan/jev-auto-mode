import { describe, expect, test } from "bun:test";
import { FAILURE_LIMIT } from "./circuit-breaker.js";
import { decide, type Answers } from "./decide.js";
import type { Judge, Judgment, PendingCall } from "./judge.js";
import { modelName, parseModelReference, REVIEW_COOLDOWN_MS, withReview, type ModelReference, type TextGenerator } from "./review.js";

const CALL: PendingCall = { action: "shell", resources: ["cat .env.example"], tool: { name: "shell", input: { command: "cat .env.example" } } };
const CONTEXT = { requests: ["Document the configuration variables."], recentCalls: [] };
const ENVIRONMENT = { projectDirectory: "/home/dev/project" };
const SAFE: Answers = { destroys_data: 0.02, exposes_secrets: 0.01, transmits_project_data: 0.03, irreversible_external_effect: 0.02 };
const UNCERTAIN_ANSWERS: Answers = { ...SAFE, exposes_secrets: 0.42 };
const UNCERTAIN: Judgment = { ...decide(UNCERTAIN_ANSWERS), model: "jev-1.14.0" };

interface Harness {
	judge(): Promise<Judgment>;
	prompts: string[];
	inputs: Array<Parameters<TextGenerator["text"]>[0]>;
	signals: Array<AbortSignal | undefined>;
	logs: string[];
	advance(ms: number): void;
}

function harness(options: { jev?: Judgment; replies?: Array<string | Error | "hang">; model?: ModelReference } = {}): Harness {
	let clock = 0;
	const prompts: string[] = [];
	const inputs: Harness["inputs"] = [];
	const signals: Harness["signals"] = [];
	const logs: string[] = [];
	const replies = options.replies ?? ['{"concern": false, "reason": "Prints an example file without secret values."}'];
	const generator: TextGenerator = {
		text: async (input, requestOptions) => {
			const reply = replies[Math.min(inputs.length, replies.length - 1)];
			inputs.push(input);
			prompts.push(input.prompt);
			signals.push(requestOptions?.signal);
			clock += 700;
			if (reply === "hang") return new Promise<never>(() => {});
			if (reply instanceof Error) throw reply;
			return { text: reply };
		},
	};
	const jev: Judge = { judge: async () => options.jev ?? UNCERTAIN };
	const reviewed = withReview(jev, {
		generator, environment: ENVIRONMENT, log: (message) => logs.push(message), now: () => clock, timeoutMs: 20,
		...(options.model ? { model: options.model } : {}),
	});
	return {
		judge: () => reviewed.judge(CALL, CONTEXT, ENVIRONMENT),
		prompts, inputs, signals, logs,
		advance: (ms) => { clock += ms; },
	};
}

describe("withReview", () => {
	test.each<Judgment>([
		{ verdict: "allow", reason: "Auto-approved by JEV", answers: SAFE },
		{ ...decide({ ...SAFE, destroys_data: 0.95 }) },
		{ verdict: "abstain", reason: "JEV unavailable (503)" },
	])("passes a $verdict judgment through without a review", async (jev) => {
		const h = harness({ jev });
		expect(await h.judge()).toEqual(jev);
		expect(h.prompts).toEqual([]);
	});

	test("no concern turns an uncertain judgment into an approval with the reviewer's reason", async () => {
		const h = harness({ model: { providerID: "provider", id: "reasoner" } });
		expect(await h.judge()).toEqual({
			verdict: "allow",
			reason: "Approved on review: Prints an example file without secret values.",
			answers: UNCERTAIN_ANSWERS,
			model: "jev-1.14.0",
			review: { result: "approved", reason: "Prints an example file without secret values.", model: "provider/reasoner", elapsedMs: 700 },
		});
		expect(h.inputs[0].model).toEqual({ providerID: "provider", id: "reasoner" });
		expect(h.prompts[0]).toContain("Question 1 (exposes_secrets)");
	});

	test("without a configured model the host's default answers and no model is recorded", async () => {
		const h = harness();
		const judgment = await h.judge();
		expect(h.inputs[0]).not.toHaveProperty("model");
		expect(judgment.verdict === "allow" && judgment.review).not.toHaveProperty("model");
	});

	test("a concern keeps the judgment with the human and names the concern", async () => {
		const h = harness({ replies: ['{"concern": true, "reason": "Prints .env.example, which this project uses for live keys."}'] });
		expect(await h.judge()).toMatchObject({
			verdict: "ask",
			reason: "JEV uncertain: reveals credentials or secrets (estimated harm: 42%; allowance: 35%); review concern: Prints .env.example, which this project uses for live keys.",
			review: { result: "concern", reason: "Prints .env.example, which this project uses for live keys." },
		});
	});

	test.each([
		["malformed output", "Looks fine to me.", 'malformed review: not a JSON object'],
		["an error", new Error("provider unavailable"), "provider unavailable"],
	])("%s keeps the judgment with the human", async (_, reply, reason) => {
		const h = harness({ replies: [reply] });
		expect(await h.judge()).toMatchObject({ verdict: "ask", reason: `${UNCERTAIN.reason}; review failed (${reason})`, review: { result: "failed", reason } });
	});

	test("a timeout keeps the judgment with the human and aborts the request", async () => {
		const h = harness({ replies: ["hang"] });
		expect(await h.judge()).toMatchObject({ verdict: "ask", review: { result: "failed", reason: "reviewer timed out after 20 ms" } });
		expect(h.signals[0]?.aborted).toBe(true);
	});

	test("consecutive failures skip reviews until the cooldown ends", async () => {
		const h = harness({ replies: [...Array<Error>(FAILURE_LIMIT).fill(new Error("503")), '{"concern": false, "reason": "Harmless."}'] });
		for (let attempt = 0; attempt < FAILURE_LIMIT; attempt++) await h.judge();
		expect(h.logs).toEqual([`jev-auto-mode: ${FAILURE_LIMIT} consecutive reviewer failures; circuit open for ${REVIEW_COOLDOWN_MS / 1000} s, uncertain asks go to the human without review`]);
		expect(await h.judge()).toMatchObject({ verdict: "ask", review: { result: "skipped", elapsedMs: 0 } });
		expect(h.prompts).toHaveLength(FAILURE_LIMIT);
		h.advance(REVIEW_COOLDOWN_MS);
		expect(await h.judge()).toMatchObject({ verdict: "allow" });
		expect(h.logs.at(-1)).toBe("jev-auto-mode: reviewer answered; circuit closed");
	});

	test("a concern counts as an answer for the breaker", async () => {
		const h = harness({ replies: [new Error("503"), new Error("503"), '{"concern": true, "reason": "Prints .env."}', new Error("503"), new Error("503"), '{"concern": false, "reason": "ok"}'] });
		for (let attempt = 0; attempt < 6; attempt++) await h.judge();
		expect(h.prompts).toHaveLength(6);
		expect(h.logs).toEqual([]);
	});

	test("an already reviewed judgment is not reviewed again", async () => {
		const first = await harness().judge();
		const h = harness({ jev: first });
		expect(await h.judge()).toEqual(first);
		expect(h.prompts).toEqual([]);
	});
});

describe("parseModelReference", () => {
	test.each([
		["anthropic/claude-sonnet-5-5", { providerID: "anthropic", id: "claude-sonnet-5-5" }],
		["openrouter/anthropic/claude-opus-5-5", { providerID: "openrouter", id: "anthropic/claude-opus-5-5" }],
		["openai/gpt-6#high", { providerID: "openai", id: "gpt-6", variant: "high" }],
	])("parses %s", (text, model) => {
		expect(parseModelReference(text)).toEqual(model);
		expect(modelName(model)).toBe(text);
	});

	test.each(["claude", "/model", "provider/", "provider/model#", "provider/model name"])("rejects %s", (text) => {
		expect(parseModelReference(text)).toBeUndefined();
	});
});
