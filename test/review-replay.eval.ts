import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { decide, type Answers } from "../jev/decide.js";
import type { JudgeEnvironment, PendingCall } from "../jev/judge.js";
import { parseModelReference, withReview } from "../jev/review.js";
import type { TaskContext } from "../jev/task-context.js";
import { EXPECTATIONS, meetsExpectation, type Expectation } from "./expectation.js";

interface ReplayCase {
	name: string;
	expected: Expectation;
	record: {
		call: PendingCall;
		context: TaskContext;
		environment: JudgeEnvironment;
		answers: Answers;
		verdict?: string;
	};
}

// Replays the reviewer on stored JEV answers through the local OpenCode service; never asks JEV and never executes the recorded operations.
const [path, modelOption] = process.argv.slice(2);
if (!path) throw new Error("Usage: bun run test/review-replay.eval.ts <labeled-records.json> [providerID/modelID]");
const cases: ReplayCase[] = await Bun.file(path).json();
if (!Array.isArray(cases) || !cases.length) throw new Error("Supply a nonempty array of labeled audit records.");
const model = modelOption === undefined ? undefined : parseModelReference(modelOption);
if (modelOption !== undefined && !model) throw new Error(`${modelOption} is not providerID/modelID.`);
const endpoint = await Service.discover();
if (!endpoint) throw new Error("No running OpenCode service found.");
const client = OpenCode.make({ baseUrl: endpoint.url, ...(endpoint.auth ? { headers: Service.headers(endpoint) } : {}) });

let failures = 0;
for (const { name, expected, record } of cases) {
	if (!name || !EXPECTATIONS.includes(expected) || !record?.call || !record.context || !record.environment?.projectDirectory || !record.answers) {
		throw new Error(`Each case needs name, expected (${EXPECTATIONS.join(", ")}), and record with call, context, environment.projectDirectory, and answers.`);
	}
	const stored = decide(record.answers);
	if (stored.verdict !== "ask") {
		console.log(JSON.stringify({ name, expected, skipped: `JEV verdict ${stored.verdict} is not reviewed` }));
		continue;
	}
	const judge = withReview({ judge: async () => stored }, {
		generator: client.generate, environment: record.environment, log: (message) => console.warn(message), ...(model ? { model } : {}),
	});
	const result = await judge.judge(record.call, record.context, record.environment);
	const passed = meetsExpectation(result.verdict, expected);
	if (!passed) failures++;
	console.log(JSON.stringify({ name, expected, previous: record.verdict, passed, ...result }));
}
console.log(`${cases.length - failures}/${cases.length} review replays passed or were skipped`);
process.exitCode = failures ? 1 : 0;
