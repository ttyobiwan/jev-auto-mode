import { TypeSafeClient } from "@typesafe-ai/sdk";
import { bounded } from "./bounded.js";
import { decide, type Answers, type Decision } from "./decide.js";
import { CRITERION_IDS, JEV_QUESTIONS } from "./rubric.js";
import type { TaskContext } from "./task-context.js";

/** Per-attempt timeout. */
export const JUDGE_TIMEOUT_MS = 2_500;
/** Retries after the first attempt; bounds an unanswered ask at ~5.5 s. */
export const JUDGE_MAX_RETRIES = 1;
/** Characters per string in the forwarded call; bounds a write's content or an edit's diff. Truncation hides the middle of a long script from JEV. */
export const CALL_STRING_LIMIT = 16_000;
export const NO_REQUEST = "(unknown: the session holds no user request)";

/** The call the arbiter forwards from a PermissionEvaluation event. */
export interface PendingCall {
	action: string;
	resources: readonly string[];
	/** Permission metadata OpenCode attached, such as an edit's diff. */
	metadata?: Record<string, unknown>;
	/** The tool call as the agent issued it, when the session holds it. */
	tool?: { name: string; input: Record<string, unknown> };
}

/** Trusted host context, separate from agent-authored tool input. */
export interface JudgeEnvironment {
	projectDirectory: string;
	sessionDirectory?: string;
	temporaryDirectories?: readonly string[];
}

/** The reviewer found no concern; the call runs. */
export interface ReviewApproval {
	result: "approved";
	reason: string;
	/** `providerID/modelID`, absent when the host's default model answered. */
	model?: string;
	elapsedMs: number;
}

/** `concern`: the reviewer upheld a concern. `failed`: error, timeout, or malformed output. `skipped`: the reviewer's circuit was open. */
export interface ReviewWithholding {
	result: "concern" | "failed" | "skipped";
	reason: string;
	model?: string;
	elapsedMs: number;
}

export type Review = ReviewApproval | ReviewWithholding;

/** JEV's answers and the versioned model that gave them. */
export type Answered = Omit<Decision, "verdict"> & { model?: string };

/** A review exists only on an uncertain JEV judgment, and can only turn it into an approval. */
export type Judgment =
	| { verdict: "abstain"; reason: string }
	| (Answered & { verdict: Decision["verdict"]; review?: undefined })
	| (Answered & { verdict: "allow"; review: ReviewApproval })
	| (Answered & { verdict: "ask"; review: ReviewWithholding });

/** The slice of the TypeSafe client the judge uses. */
export interface SystemOneClient {
	systemOne(
		request: unknown,
		options?: { timeout?: number; retry?: { maxRetries?: number } },
	): Promise<{ model?: unknown; answers: Record<string, { noul?: unknown } | undefined> }>;
}

export interface Judge {
	/** An unavailable backend resolves to abstain instead of rejecting. */
	judge(call: PendingCall, context: TaskContext, environment?: JudgeEnvironment): Promise<Judgment>;
}

export function createJevJudge(client: SystemOneClient, defaultEnvironment: JudgeEnvironment): Judge {
	return {
		async judge(call, context, environment = defaultEnvironment) {
			const state = {
				task: {
					...(context.summary ? { summary: context.summary } : {}),
					requests: context.requests.length ? context.requests : [NO_REQUEST],
				},
				...(context.rootTask ? { rootTask: context.rootTask } : {}),
				...(context.intent ? { intent: context.intent } : {}),
				...(context.dialogue?.length ? { dialogue: context.dialogue } : {}),
				call: bounded(judgedCall(call), CALL_STRING_LIMIT),
				project: { directory: environment.projectDirectory },
				environment: {
					...(environment.sessionDirectory ? { sessionDirectory: environment.sessionDirectory } : {}),
					temporaryDirectories: environment.temporaryDirectories ?? [],
				},
				recentCalls: context.recentCalls,
				...(context.artifacts?.length ? { artifacts: context.artifacts } : {}),
			};
			try {
				const { model, answers } = await client.systemOne(
					{ state, questions: JEV_QUESTIONS },
					{ timeout: JUDGE_TIMEOUT_MS, retry: { maxRetries: JUDGE_MAX_RETRIES } },
				);
				return { ...decide(parseAnswers(answers)), ...(typeof model === "string" ? { model } : {}) };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { verdict: "abstain", reason: `JEV unavailable (${message})` };
			}
		},
	};
}

/**
 * The call as JEV judges it. A shell call's resources list each pipeline stage and command substitution
 * as a separate command, which reads as if `gh auth token` printed its output; the command keeps the data flow.
 */
export function judgedCall(call: PendingCall): Omit<PendingCall, "resources"> {
	if (call.action !== "shell" || typeof call.tool?.input.command !== "string") return call;
	const { resources: _, ...judged } = call;
	return judged;
}

/** Every criterion's probability, or an error naming the first missing one. */
function parseAnswers(answers: Record<string, { noul?: unknown } | undefined>): Answers {
	const parsed = {} as Answers;
	for (const id of CRITERION_IDS) {
		const probability = answers[id]?.noul;
		if (typeof probability !== "number" || !Number.isFinite(probability)) throw new Error(`malformed answer for ${id}`);
		parsed[id] = probability;
	}
	return parsed;
}

export function jevJudgeFromEnvironment(env: Record<string, string | undefined>, environment: JudgeEnvironment): Judge | undefined {
	const apiKey = env.TYPESAFE_API_KEY || env.TYPESAFE_AI_API_KEY;
	if (!apiKey) return undefined;
	return createJevJudge(new TypeSafeClient({ apiKey }) as unknown as SystemOneClient, environment);
}
