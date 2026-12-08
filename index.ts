import { Plugin } from "@opencode/plugin";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
import { BoundedMap } from "./bounded-map.js";
import { createAutoCommand } from "./command.js";
import { bounded } from "./jev/bounded.js";
import { withCircuitBreaker } from "./jev/circuit-breaker.js";
import { failingCriteria } from "./jev/decide.js";
import { CALL_STRING_LIMIT, jevJudgeFromEnvironment, type Judge, type JudgeEnvironment, type Judgment, type PendingCall } from "./jev/judge.js";
import { createReferralLog, type ReferralLog } from "./jev/referrals.js";
import { parseModelReference, withReview, type ModelReference } from "./jev/review.js";
import { taskContext, toolCall, type TaskContext } from "./jev/task-context.js";
import { createModeController, type ModeController } from "./mode.js";
import { AutoModeRpc } from "./rpc.js";

/** Tool calls whose judgment is retained for their later asks; an entry holds one judgment and a few action names, under about 2 KB. */
export const CALL_JUDGMENT_LIMIT = 64;

/** The judgment of a tool call's first ask; later asks reuse it only when both describe the tool input. */
export interface CallJudgment {
	/** The action of the ask that produced the judgment. */
	action: string;
	/** The tool name, known once the producing ask has read the session; undefined when the session holds no such call. */
	tool: Promise<string | undefined>;
	judgment: Promise<Judgment>;
	/** Actions of the asks that claimed the judgment, the producer's included; a repeated action is a different operation. */
	claimedActions: Set<string>;
	/** The audit key of the ask that produced the judgment. */
	auditKey: string;
	/** Asks of the call so far, for distinct audit keys. */
	asks: number;
}

/**
 * Whether an ask describes the operation in the tool input. A tool such as Code Mode's `execute` asks
 * for each tool its script calls, under one tool call ID; those asks are separate operations.
 */
export function describesToolInput(action: string, tool: string | undefined): boolean {
	return tool !== undefined && (action === tool || action === "external_directory");
}

export interface EvaluationContext {
	judge: Judge | undefined;
	environment: JudgeEnvironment;
	modes: ModeController;
	session: Pick<Plugin.Context["session"], "context" | "get">;
	storage: Pick<Plugin.Context["storage"], "set">;
	/** Keyed by session and tool call ID. */
	callJudgments: BoundedMap<string, CallJudgment>;
	referrals: ReferralLog;
	log(message: string): void;
}

/** What the judge saw; a shared judgment's later asks have no context of their own. */
interface JudgedAsk {
	call: PendingCall;
	context: TaskContext | null;
	environment: JudgeEnvironment | null;
	judgment: Judgment;
	elapsedMs: number;
	/** The audit key of the ask whose judgment this ask reused. */
	sharedFrom?: string;
}

export async function evaluatePermission(event: PermissionEvaluation, deps: EvaluationContext): Promise<void> {
	if (event.effect !== "ask") return;
	let rootSessionID: string;
	try {
		const mode = await deps.modes.get(event.sessionID);
		if (!mode.enabled) return;
		rootSessionID = mode.rootSessionID;
	} catch (error) {
		deps.log(`jev-auto-mode: mode unavailable (${String(error)}); leaving the ask to the human`);
		return;
	}
	if (event.action === "edit") {
		event.effect = "allow";
		event.message = "Edit approved by auto mode";
		return;
	}
	if (!deps.judge) return;
	const toolCallId = event.source?.type === "tool" ? event.source.id : "";
	const judged = await judgeAsk(event, rootSessionID, deps.judge, deps, toolCallId);
	const { judgment } = judged;
	if (judgment.verdict === "ask" && toolCallId) {
		deps.referrals.record(event.sessionID, toolCallId, failingCriteria(judgment.answers).map(({ id }) => id));
	}
	if (judgment.verdict === "abstain" || judgment.verdict === "ask") {
		deps.log(`jev-auto-mode: ${judgment.reason}; leaving the ask to the human`);
		return;
	}
	event.effect = judgment.verdict;
	event.message = judgment.reason;
}

/**
 * An ask reuses its call's judgment when both it and the producing ask describe the tool input and no
 * earlier ask of the call claimed its action; concurrent asks share the pending request. Every other ask
 * is judged on its own. An abstention is not retained, so a later ask retries. Each ask still reaches
 * the human on its own when the verdict is `ask`.
 */
async function judgeAsk(event: PermissionEvaluation, rootSessionID: string, judge: Judge, deps: EvaluationContext, toolCallId: string): Promise<JudgedAsk> {
	const started = Date.now();
	const cacheKey = `${event.sessionID}:${toolCallId}`;
	const existing = toolCallId ? deps.callJudgments.get(cacheKey) : undefined;
	if (existing) {
		const auditKey = `${existing.auditKey}-${++existing.asks}`;
		const unclaimed = !existing.claimedActions.has(event.action);
		existing.claimedActions.add(event.action);
		const tool = await existing.tool;
		if (unclaimed && describesToolInput(existing.action, tool) && describesToolInput(event.action, tool)) {
			const call: PendingCall = { action: event.action, resources: event.resources, ...(event.metadata ? { metadata: event.metadata } : {}) };
			return recorded(deps, event, auditKey, { call, context: null, environment: null, judgment: await existing.judgment, elapsedMs: Date.now() - started, sharedFrom: existing.auditKey });
		}
		const own = await judgeCall(await readCall(event, rootSessionID, deps, toolCallId), judge);
		return recorded(deps, event, auditKey, { ...own, elapsedMs: Date.now() - started });
	}
	const auditKey = `decision/${started}-${toolCallId || randomUUID()}`;
	const reading = readCall(event, rootSessionID, deps, toolCallId);
	const judging = reading.then((read) => judgeCall(read, judge));
	if (toolCallId) {
		const entry: CallJudgment = {
			action: event.action,
			tool: reading.then(({ call }) => call.tool?.name, () => undefined),
			judgment: judging.then(({ judgment }) => judgment, (error): Judgment => ({ verdict: "abstain", reason: `judgment failed (${String(error)})` })),
			claimedActions: new Set([event.action]),
			auditKey,
			asks: 1,
		};
		deps.callJudgments.set(cacheKey, entry);
		void entry.judgment.then(({ verdict }) => {
			if (verdict === "abstain" && deps.callJudgments.get(cacheKey) === entry) deps.callJudgments.delete(cacheKey);
		});
	}
	return recorded(deps, event, auditKey, { ...(await judging), elapsedMs: Date.now() - started });
}

function recorded(deps: EvaluationContext, event: PermissionEvaluation, auditKey: string, judged: JudgedAsk): JudgedAsk {
	void recordAudit(deps, event, auditKey, judged);
	return judged;
}

interface ReadCall {
	call: PendingCall;
	context: TaskContext;
	environment: JudgeEnvironment;
}

async function readCall(event: PermissionEvaluation, rootSessionID: string, deps: EvaluationContext, toolCallId: string): Promise<ReadCall> {
	const [messages, rootMessages, directory] = await Promise.all([
		sessionMessages(deps, event.sessionID),
		rootSessionID !== event.sessionID ? sessionMessages(deps, rootSessionID) : undefined,
		sessionDirectory(deps, event.sessionID),
	]);
	const environment = { ...deps.environment, ...(directory ? { sessionDirectory: directory } : {}) };
	const tool = toolCallId ? toolCall(messages, toolCallId) : undefined;
	const call: PendingCall = {
		action: event.action,
		resources: event.resources,
		...(event.metadata ? { metadata: event.metadata } : {}),
		...(tool ? { tool } : {}),
	};
	const context = taskContext(messages, toolCallId, rootMessages, deps.referrals.forSession(event.sessionID));
	return { call, context, environment };
}

async function judgeCall(read: ReadCall, judge: Judge): Promise<ReadCall & { judgment: Judgment }> {
	return { ...read, judgment: await judge.judge(read.call, read.context, read.environment) };
}

async function sessionMessages(deps: EvaluationContext, sessionID: string) {
	try {
		return await deps.session.context({ sessionID });
	} catch (error) {
		deps.log(`jev-auto-mode: session context unavailable (${String(error)}); judging the call alone`);
		return [];
	}
}

async function sessionDirectory(deps: EvaluationContext, sessionID: string): Promise<string | undefined> {
	try {
		return (await deps.session.get({ sessionID })).location.directory;
	} catch (error) {
		deps.log(`jev-auto-mode: session location unavailable (${String(error)}); judging without a session directory`);
		return undefined;
	}
}

/** Audit failures must not block permission evaluation. */
async function recordAudit(deps: EvaluationContext, event: PermissionEvaluation, key: string, judged: JudgedAsk): Promise<void> {
	const { judgment } = judged;
	const answered = judgment.verdict === "abstain" ? undefined : judgment;
	const record = {
		time: new Date().toISOString(),
		sessionID: event.sessionID,
		agent: event.agent ?? null,
		action: event.action,
		resources: [...event.resources],
		call: bounded(judged.call, CALL_STRING_LIMIT),
		context: judged.context,
		environment: judged.environment,
		sharedFrom: judged.sharedFrom ?? null,
		answers: answered?.answers ?? null,
		model: answered?.model ?? null,
		verdict: judgment.verdict,
		reason: judgment.reason,
		review: answered?.review ?? null,
		elapsedMs: judged.elapsedMs,
	};
	try {
		await deps.storage.set(key, JSON.parse(JSON.stringify(record)));
	} catch (error) {
		deps.log(`jev-auto-mode: audit write failed (${String(error)})`);
	}
}

/** `reviewModel` option: `providerID/modelID` or `providerID/modelID#variant`. */
function reviewModel(options: Plugin.Context["options"], log: (message: string) => void): { model?: ModelReference } | undefined {
	const value: unknown = options.reviewModel;
	if (value === undefined) return {};
	const model = typeof value === "string" ? parseModelReference(value) : undefined;
	if (model) return { model };
	log(`jev-auto-mode: reviewModel ${JSON.stringify(value)} is not providerID/modelID; uncertain asks go to the human without review`);
	return undefined;
}

export default Plugin.define({
	// Retain the storage namespace for saved session modes and decision records.
	id: "jev-auto-mode",
	async setup(ctx) {
		const log = (message: string) => console.warn(message);
		const modes = createModeController({ getSession: ctx.session.get, storage: ctx.storage });
		const toggle = async (sessionID: string) => {
			const state = await modes.toggle(sessionID);
			try {
				await rpc.events.emit("changed", { rootSessionID: state.rootSessionID });
			} catch (error) {
				log(`jev-auto-mode: auto mode changed but notification failed (${String(error)})`);
			}
			return state;
		};
		const rpc = await ctx.rpc.register(AutoModeRpc, {
			get: async (input) => modes.get((input as { sessionID: string }).sessionID),
			toggle: async (input) => toggle((input as { sessionID: string }).sessionID),
		});
		await ctx.command.transform((editor) => {
			editor.add(createAutoCommand({
				toggle,
				notify: async (sessionID, text) => { await ctx.session.synthetic({ sessionID, text, resume: false }); },
			}));
		});
		const environment: JudgeEnvironment = {
			projectDirectory: ctx.location.project.directory,
			temporaryDirectories: [join(realpathSync(tmpdir()), "opencode")],
		};
		const jev = jevJudgeFromEnvironment(process.env, environment);
		if (!jev) {
			log("jev-auto-mode: no TYPESAFE_API_KEY or TYPESAFE_AI_API_KEY set; non-edit asks keep prompting the user");
		}
		const review = reviewModel(ctx.options, log);
		const breaker = jev && withCircuitBreaker(jev, { log });
		const judge = breaker && review ? withReview(breaker, { generator: ctx.generate, ...review, environment, log }) : breaker;
		const deps: EvaluationContext = {
			judge, environment, modes, session: ctx.session, storage: ctx.storage, log,
			callJudgments: new BoundedMap(CALL_JUDGMENT_LIMIT),
			referrals: createReferralLog(),
		};
		await ctx.permission.hook("evaluate", (event) => evaluatePermission(event, deps));
	},
});
