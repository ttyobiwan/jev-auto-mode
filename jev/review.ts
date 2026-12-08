import { createCircuitBreaker, type CircuitBreakerDeps } from "./circuit-breaker.js";
import { failingCriteria } from "./decide.js";
import type { Answered, Judge, JudgeEnvironment, Judgment, Review } from "./judge.js";
import { parseFinding, reviewPrompt } from "./review-prompt.js";

/** Bounds how long a slow reviewer delays the human's prompt for an uncertain ask. */
export const REVIEW_TIMEOUT_MS = 20_000;
/** How long an open reviewer breaker sends uncertain asks to the human without review. */
export const REVIEW_COOLDOWN_MS = 15 * 60_000;

export interface ModelReference {
	providerID: string;
	id: string;
	variant?: string;
}

/** The slice of the plugin context's `generate` the reviewer uses. */
export interface TextGenerator {
	text(input: { prompt: string; model?: ModelReference }, options?: { signal?: AbortSignal }): Promise<{ text: string }>;
}

export interface ReviewDeps extends CircuitBreakerDeps {
	generator: TextGenerator;
	/** Absent: the host's default model for text generation. */
	model?: ModelReference;
	/** Used when the caller passes no environment. */
	environment: JudgeEnvironment;
	/** Defaults to REVIEW_TIMEOUT_MS. */
	timeoutMs?: number;
}

/** A reasoning model reviews uncertain judgments; it can only turn `ask` into `allow`. */
export function withReview(judge: Judge, deps: ReviewDeps): Judge {
	const now = deps.now ?? Date.now;
	const timeoutMs = deps.timeoutMs ?? REVIEW_TIMEOUT_MS;
	const breaker = createCircuitBreaker({ service: "reviewer", whileOpen: "uncertain asks go to the human without review", cooldownMs: REVIEW_COOLDOWN_MS }, deps);
	const model = deps.model ? { model: modelName(deps.model) } : {};
	return {
		async judge(call, context, environment = deps.environment) {
			const judgment = await judge.judge(call, context, environment);
			if (judgment.verdict !== "ask" || judgment.review) return judgment;
			const openUntil = breaker.openUntil();
			if (openUntil !== undefined) {
				return reviewed(judgment, { result: "skipped", reason: `reviewer unavailable (circuit open until ${new Date(openUntil).toISOString()})`, elapsedMs: 0, ...model });
			}
			const started = now();
			const prompt = reviewPrompt({ call, context, environment, concerns: failingCriteria(judgment.answers) });
			try {
				const { text } = await generateWithin(deps.generator, { prompt, ...(deps.model ? { model: deps.model } : {}) }, timeoutMs);
				const finding = parseFinding(text);
				breaker.succeeded();
				return reviewed(judgment, { result: finding.concern ? "concern" : "approved", reason: finding.reason, elapsedMs: now() - started, ...model });
			} catch (error) {
				breaker.failed();
				const message = error instanceof Error ? error.message : String(error);
				return reviewed(judgment, { result: "failed", reason: message, elapsedMs: now() - started, ...model });
			}
		},
	};
}

/** The uncertain judgment after its review: approval allows the call, any other result keeps it with the human. */
export function reviewed({ reason, answers, model }: Answered, review: Review): Judgment {
	const jev = { answers, ...(model !== undefined ? { model } : {}) };
	if (review.result === "approved") return { ...jev, verdict: "allow", reason: `Approved on review: ${review.reason}`, review };
	const detail = review.result === "concern" ? `review concern: ${review.reason}` : `review ${review.result} (${review.reason})`;
	return { ...jev, verdict: "ask", reason: `${reason}; ${detail}`, review };
}

/** `providerID/modelID`, with `#variant` when set. */
export function modelName(model: ModelReference): string {
	return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

/** Parses `providerID/modelID` or `providerID/modelID#variant`; the model ID can contain slashes. */
export function parseModelReference(text: string): ModelReference | undefined {
	const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(text.trim());
	if (!match) return undefined;
	const [, providerID, id, variant] = match;
	return { providerID, id, ...(variant ? { variant } : {}) };
}

/** Rejects after `timeoutMs` even when the generator ignores the abort signal. */
async function generateWithin(generator: TextGenerator, input: Parameters<TextGenerator["text"]>[0], timeoutMs: number): Promise<{ text: string }> {
	const controller = new AbortController();
	const expired = new Promise<never>((_, reject) => {
		controller.signal.addEventListener("abort", () => reject(new Error(`reviewer timed out after ${timeoutMs} ms`)), { once: true });
	});
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await Promise.race([generator.text(input, { signal: controller.signal }), expired]);
	} finally {
		clearTimeout(timer);
	}
}
