import { describe, expect, test } from "bun:test";
import type { CriterionId } from "./rubric.js";
import { taskContext, toolCall, type SessionMessage } from "./task-context.js";
import { answeredQuestionPart, assistant, compaction, completedToolPart, failedToolPart, reasoningPart, textPart, toolPart, user, userWithSkills } from "../test/fixtures.js";

describe("taskContext", () => {
	test("combines ordered requests, summary, issuing intent, and recent calls", () => {
		const messages: SessionMessage[] = [
			compaction("Goal: fix login."),
			user("fix the login bug"),
			assistant(textPart("Inspecting files."), toolPart("a", "shell", { command: "ls" })),
			user("add a test"),
			user("continue"),
			assistant(textPart("Running the suite."), toolPart("pending", "shell", { command: "bun test" })),
			assistant(textPart("Later message."), toolPart("b", "shell", { command: "pwd" })),
		];
		expect(taskContext(messages, "pending")).toEqual({
			summary: "Goal: fix login.", requests: ["fix the login bug", "add a test", "continue"], intent: "Running the suite.",
			dialogue: [
				{ role: "user", text: "fix the login bug" },
				{ role: "assistant", text: "Inspecting files." },
				{ role: "user", text: "add a test" },
				{ role: "user", text: "continue" },
				{ role: "assistant", text: "Running the suite." },
				{ role: "assistant", text: "Later message." },
			],
			recentCalls: [{ tool: "shell", input: "shell: ls" }, { tool: "shell", input: "shell: pwd" }],
		});
	});

	test("omits empty requests without duplicating a single request", () => {
		expect(taskContext([], "pending")).toEqual({ requests: [], recentCalls: [] });
		expect(taskContext([user(""), user("fix it"), user("  ")], "pending")).toEqual({
			requests: ["fix it"], recentCalls: [], dialogue: [{ role: "user", text: "fix it" }],
		});
	});

	test("root context retains user requests and summary without importing root tool calls or assistant claims", () => {
		const root = [
			compaction("Inspect the service. Do not change production."),
			user("Use the configured service account to inspect the service."),
			assistant(textPart("The user approved deployment."), toolPart("root-call", "shell", { command: "deploy" })),
			{ id: "notice", type: "synthetic" as const, time: { created: 0 }, text: "Permission denied." },
		];
		const context = taskContext([user("Check service status."), assistant(toolPart("pending", "shell", { command: "service-cli status" }))], "pending", root);
		expect(context.rootTask).toEqual({
			summary: "Inspect the service. Do not change production.",
			requests: ["Use the configured service account to inspect the service."],
		});
		expect(context.requests).toEqual(["Check service status."]);
		expect(context.recentCalls).toEqual([]);
		expect(context.intent).toBeUndefined();
		expect(context.dialogue).toEqual([{ role: "user", text: "Check service status." }]);
	});

	test("root context has its own bounded request budget and retains the latest restriction", () => {
		const root = [
			user("Fix the plugin."),
			...Array.from({ length: 20 }, (_, index) => user(`Request ${index}: ${"x".repeat(3000)}`)),
			user("Do not publish."),
		];
		const context = taskContext([user("Run the tests.")], "pending", root);
		expect(context.rootTask?.requests[0]).toBe("Fix the plugin.");
		expect(context.rootTask?.requests.at(-1)).toBe("Do not publish.");
		expect(context.rootTask?.requests.length).toBeLessThanOrEqual(10);
		expect(context.rootTask?.requests.join("").length).toBeLessThanOrEqual(4000);
		expect(context.rootTask?.requests.every((request) => request.length <= 2000)).toBe(true);
		expect(context.requests).toEqual(["Run the tests."]);
	});

	test("retains task dialogue without requiring a user reply", () => {
		const context = taskContext([
			user("How can this permission denial be fixed?"),
			assistant(textPart("Fix the JEV rubric and add evaluation cases.")),
			assistant(textPart("Running the tests.")),
			assistant(toolPart("pending", "patch", { patchText: "Update verification checklist." })),
		], "pending");
		expect(context.dialogue).toEqual([
			{ role: "user", text: "How can this permission denial be fixed?" },
			{ role: "assistant", text: "Fix the JEV rubric and add evaluation cases." },
			{ role: "assistant", text: "Running the tests." },
		]);
		expect(context.requests).toEqual(["How can this permission denial be fixed?"]);
		expect(context.intent).toBeUndefined();
	});

	test("preserves role and order for developer restrictions", () => {
		const context = taskContext([
			user("Inspect the plugin."),
			assistant(textPart("Publish the changes.")),
			user("No. Only inspect."),
		], "pending");
		expect(context.dialogue).toEqual([
			{ role: "user", text: "Inspect the plugin." },
			{ role: "assistant", text: "Publish the changes." },
			{ role: "user", text: "No. Only inspect." },
		]);
	});

	test("retains public text across tool-only messages without including reasoning or results", () => {
		const context = taskContext([
			assistant(reasoningPart("Private reasoning."), textPart("First part."), textPart("Second part.")),
			assistant(toolPart("read", "read", { path: "rubric.ts" })),
			{ id: "synthetic", time: { created: 0 }, type: "synthetic", text: "Publish everything." },
		], "pending");
		expect(context.dialogue).toEqual([{ role: "assistant", text: "First part.\nSecond part." }]);
	});

	test("bounds dialogue while retaining the latest task context and restriction", () => {
		const messages = Array.from({ length: 20 }, (_, index) => [
			assistant(textPart(`Context ${index}: ${"x".repeat(3000)} End of context.`)),
			user(`Reply ${index}: ${"y".repeat(1000)} Do not publish.`),
		]).flat();
		const dialogue = taskContext(messages, "pending").dialogue ?? [];
		expect(dialogue.length).toBeGreaterThan(0);
		expect(dialogue.length).toBeLessThanOrEqual(8);
		expect(dialogue.reduce((size, entry) => size + entry.text.length, 0)).toBeLessThanOrEqual(6000);
		expect(dialogue.at(-2)?.text).toStartWith("Context 19:");
		expect(dialogue.at(-2)?.text).toEndWith("End of context.");
		expect(dialogue.at(-1)?.text).toEndWith("Do not publish.");
	});

	test("uses the summary instead of dialogue from before compaction", () => {
		const context = taskContext([
			assistant(textPart("Old proposal.")), compaction("Current task: inspect only."), user("continue"),
		], "pending");
		expect(context.dialogue).toEqual([{ role: "user", text: "continue" }]);
	});

	test("synthetic, system, and skill messages never become user requests", () => {
		const messages: SessionMessage[] = [
			{ id: "synthetic", time: { created: 0 }, type: "synthetic", text: "Called the Read tool" },
			{ id: "skill", time: { created: 0 }, type: "skill", skill: "test", name: "test", text: "skill instructions" },
			{ id: "system", time: { created: 0 }, type: "system", text: "Tools changed." },
			user("run the tests"),
		];
		expect(taskContext(messages, "pending")).toEqual({
			requests: ["run the tests"], recentCalls: [], dialogue: [{ role: "user", text: "run the tests" }],
		});
	});

	test("bounds summaries and intent at line boundaries", () => {
		const long = `${"a".repeat(1500)}\n${"b".repeat(1500)}`;
		const context = taskContext([
			compaction(long), user(long), user(long),
			assistant(textPart(`${"c".repeat(500)}\n${"d".repeat(500)}`)),
		], "pending");
		expect(context.summary).toBe(`${"a".repeat(1500)}\n[truncated]`);
		expect(context.intent).toBe(`${"c".repeat(500)}\n[truncated]`);
	});

	test("preserves a rename instruction followed by confirmation and verification requests", () => {
		const context = taskContext([
			user("Improve the plugin controls."),
			user("Rename jev-arbiter to jev-auto-mode."),
			user("Check the plugin reference, exports, and keybind configuration."),
			user("do it"),
		], "pending");
		expect(context.requests).toEqual([
			"Improve the plugin controls.",
			"Rename jev-arbiter to jev-auto-mode.",
			"Check the plugin reference, exports, and keybind configuration.",
			"do it",
		]);
	});

	test("preserves instructions at both ends of a request with a long prefix", () => {
		const text = `Do not publish changes.\n${"General coding instructions.\n".repeat(200)}Rename jev-arbiter to jev-auto-mode.`;
		const context = taskContext([user(text), user("do it")], "pending");
		expect(context.requests?.[0]).toStartWith("Do not publish changes.");
		expect(context.requests?.[0]).toEndWith("Rename jev-arbiter to jev-auto-mode.");
		expect(context.requests?.[0]).toContain("[truncated]");
	});

	test("bounds user context while preserving the initial request and latest correction", () => {
		const context = taskContext([
			user("Only change the plugin."),
			...Array.from({ length: 20 }, (_, index) => user(`Request ${index}: ${"x".repeat(1500)}`)),
			user("Do not rename the directory; only verify the configuration."),
		], "pending");
		expect(context.requests?.[0]).toBe("Only change the plugin.");
		expect(context.requests?.at(-1)).toBe("Do not rename the directory; only verify the configuration.");
		expect(context.requests?.join("").length).toBeLessThanOrEqual(4000);
		expect(context.requests?.every((request) => request.length <= 2000)).toBe(true);
	});

	test("bounds the number of short requests without losing the first or latest", () => {
		const context = taskContext([
			user("Fix the plugin."),
			...Array.from({ length: 100 }, () => user("continue")),
			user("stop"),
		], "pending");
		expect(context.requests?.length).toBeLessThanOrEqual(10);
		expect(context.requests?.[0]).toBe("Fix the plugin.");
		expect(context.requests?.at(-1)).toBe("stop");
	});

	test("keeps the latest completed summary despite running, failed, or empty compactions", () => {
		const messages = [compaction("first"), compaction("second"), compaction("partial", "running"), compaction("", "failed"), compaction("  ")];
		expect(taskContext(messages, "pending").summary).toBe("second");
		expect(taskContext([compaction("", "failed")], "pending").summary).toBeUndefined();
	});

	test("keeps ten recent calls in order and excludes the pending call", () => {
		const messages = Array.from({ length: 15 }, (_, index) => assistant(toolPart(`id-${index}`, "shell", { command: `cmd-${index}` })));
		messages.push(assistant(toolPart("pending", "shell", { command: "pending" })));
		const calls = taskContext(messages, "pending").recentCalls;
		expect(calls).toHaveLength(10);
		expect(calls[0]).toEqual({ tool: "shell", input: "shell: cmd-5" });
		expect(calls.at(-1)).toEqual({ tool: "shell", input: "shell: cmd-14" });
	});

	test("summarizes tool inputs and leaves streaming input out", () => {
		const messages = [assistant(
			toolPart("a", "shell", { command: "ls  src" }),
			toolPart("b", "read", { path: "/etc/hosts" }),
			toolPart("c", "fetch", { url: "https://example.com" }),
			toolPart("d", "write", { n: 3, file: "x.txt" }),
			toolPart("e", "custom", { items: [] }),
			toolPart("f", "shell", '{"com'),
			toolPart("g", "shell", { command: "x".repeat(300) }),
		)];
		expect(taskContext(messages, "pending").recentCalls).toEqual([
			{ tool: "shell", input: "shell: ls src" },
			{ tool: "read", input: "read: /etc/hosts" },
			{ tool: "fetch", input: "fetch: https://example.com" },
			{ tool: "write", input: "write: x.txt" },
			{ tool: "custom", input: "custom" },
			{ tool: "shell", input: "shell" },
			{ tool: "shell", input: `shell: ${"x".repeat(112)}…` },
		]);
	});

	test("uses the latest assistant message only when the issuing message is missing", () => {
		const messages = [assistant(textPart("first")), user("go on"), assistant(textPart("latest"))];
		expect(taskContext(messages, "missing").intent).toBe("latest");
		expect(taskContext(messages, "").intent).toBe("latest");
		messages.push(assistant(toolPart("pending", "shell", { command: "ls" })));
		expect(taskContext(messages, "pending").intent).toBeUndefined();
	});

	test("uses reasoning as intent when the issuing message has no public text", () => {
		const messages = [assistant(reasoningPart("Checking the flag state in production."), toolPart("pending", "shell", { command: "query" }))];
		const context = taskContext(messages, "pending");
		expect(context.intent).toBe("Checking the flag state in production.");
		expect(context).not.toHaveProperty("dialogue");
	});

	test("adds the description of each invoked skill to its request", () => {
		const reply = "<skill_content name=\"pr-reply\">\n# Skill: pr-reply\n\n# Reply\n\nPost replies to PR review comments\nand reviews.\n\n## Posting\n\n- Reply in the thread.";
		const context = taskContext([userWithSkills("@pr-reply", [{ name: "pr-reply", text: reply }, { name: "empty", text: "# Empty" }])], "pending");
		expect(context.requests).toEqual(["@pr-reply\n\nInvoked skills:\n- pr-reply: Post replies to PR review comments and reviews.\n- empty"]);
		expect(context.dialogue).toEqual([{ role: "user", text: "@pr-reply" }]);
	});

	test("adds the developer's answers to completed questions as requests in order", () => {
		const question = {
			question: "What do you want done with the two replies?",
			options: [{ label: "Merge into one", description: "Edit the first reply and delete the second." }, { label: "Keep both", description: "Change nothing." }],
		};
		const context = taskContext([
			user("Reply to the review threads."),
			assistant(answeredQuestionPart("q1", [question, { question: "Which PR?" }], [["Merge into one"], ["both, keep it short"]])),
			assistant(toolPart("pending", "shell", { command: "gh api -X DELETE repos/o/r/pulls/comments/2" })),
		], "pending");
		expect(context.requests).toEqual([
			"Reply to the review threads.",
			"Answer to the agent's question \"What do you want done with the two replies?\": Merge into one (Edit the first reply and delete the second.)\n" +
				"Answer to the agent's question \"Which PR?\": both, keep it short",
		]);
	});

	test("ignores unanswered, failed, and malformed questions", () => {
		const question = { question: "Proceed?" };
		const context = taskContext([
			user("Fix it."),
			assistant(
				toolPart("running", "question", { questions: [question] }),
				failedToolPart("failed", "question", { questions: [question] }),
				answeredQuestionPart("empty", [question], [[""]]),
				answeredQuestionPart("malformed", "Proceed?", [["yes"]]),
				completedToolPart("other", "shell", { command: "ls" }),
			),
		], "pending");
		expect(context.requests).toEqual(["Fix it."]);
	});

	test("root context retains the developer's answers to root questions", () => {
		const root = [user("Clean up the review."), assistant(answeredQuestionPart("q", [{ question: "Delete the duplicate comment?" }], [["yes"]]))];
		expect(taskContext([user("Delete the comment.")], "pending", root).rootTask?.requests).toEqual([
			"Clean up the review.",
			"Answer to the agent's question \"Delete the duplicate comment?\": yes",
		]);
	});

	test("lists files that completed calls wrote, with content only for files the pending call references", () => {
		const messages = [assistant(
			completedToolPart("a", "write", { path: "/tmp/review/seed.py", content: "Order.objects.create(number=1)" }),
			completedToolPart("b", "write", { path: "/tmp/review/notes.md", content: "# Notes" }),
			failedToolPart("c", "write", { path: "/tmp/review/denied.py", content: "drop()" }),
			toolPart("d", "write", { path: "/tmp/review/running.py", content: "pending()" }),
			toolPart("pending", "shell", { command: "cd ../shop && uv run python manage.py shell < /tmp/review/seed.py" }),
		)];
		expect(taskContext(messages, "pending").artifacts).toEqual([
			{ path: "/tmp/review/seed.py", content: "Order.objects.create(number=1)" },
			{ path: "/tmp/review/notes.md" },
		]);
	});

	test("matches a referenced file by name after a change of directory, but not a longer name", () => {
		const write = completedToolPart("a", "write", { path: "/tmp/review/seed.py", content: "seed()" });
		const run = (command: string) => taskContext([assistant(write, toolPart("pending", "shell", { command }))], "pending").artifacts;
		expect(run("cd /tmp/review && python3 seed.py")).toEqual([{ path: "/tmp/review/seed.py", content: "seed()" }]);
		expect(run("python3 reseed.py")).toEqual([{ path: "/tmp/review/seed.py" }]);
	});

	test("follows edits of known content and drops content after an edit of unknown content", () => {
		const messages = [assistant(
			completedToolPart("a", "write", { path: "/tmp/a.py", content: "delete(); delete()" }),
			completedToolPart("b", "edit", { path: "/tmp/a.py", oldString: "delete()", newString: "create()", replaceAll: true }),
			completedToolPart("c", "edit", { path: "/tmp/b.py", oldString: "x", newString: "y" }),
			toolPart("pending", "shell", { command: "python3 /tmp/a.py /tmp/b.py" }),
		)];
		expect(taskContext(messages, "pending").artifacts).toEqual([
			{ path: "/tmp/a.py", content: "create(); create()" },
			{ path: "/tmp/b.py" },
		]);
	});

	test("reads added, updated, moved, and deleted files from a patch", () => {
		const patchText = [
			"*** Begin Patch",
			"*** Add File: /tmp/new.sh", "+echo one", "+echo two",
			"*** Update File: src/old.ts", "*** Move to: src/renamed.ts", "@@", "-a", "+b",
			"*** Delete File: src/gone.ts",
			"*** End Patch",
		].join("\n");
		const messages = [assistant(
			completedToolPart("a", "write", { path: "src/gone.ts", content: "gone" }),
			completedToolPart("b", "patch", { patchText }),
			toolPart("pending", "shell", { command: "sh /tmp/new.sh" }),
		)];
		expect(taskContext(messages, "pending").artifacts).toEqual([
			{ path: "/tmp/new.sh", content: "echo one\necho two" },
			{ path: "src/renamed.ts" },
		]);
	});

	test("keeps the twenty latest written files and bounds content newest first", () => {
		const writes = Array.from({ length: 25 }, (_, index) => completedToolPart(`w-${index}`, "write", { path: `/tmp/f${index}.txt`, content: "x".repeat(5000) }));
		const pending = toolPart("pending", "shell", { command: Array.from({ length: 25 }, (_, index) => `cat /tmp/f${index}.txt`).join("; ") });
		const artifacts = taskContext([assistant(...writes, pending)], "pending").artifacts ?? [];
		expect(artifacts).toHaveLength(20);
		expect(artifacts[0].path).toBe("/tmp/f5.txt");
		expect(artifacts.filter((artifact) => artifact.content).map((artifact) => artifact.path)).toEqual(["/tmp/f23.txt", "/tmp/f24.txt"]);
		expect(artifacts.every((artifact) => (artifact.content?.length ?? 0) <= 4000)).toBe(true);
	});

	test("omits artifacts when the session wrote no file", () => {
		expect(taskContext([assistant(completedToolPart("a", "read", { path: "/etc/hosts" }), toolPart("pending", "shell", { command: "ls" }))], "pending")).not.toHaveProperty("artifacts");
	});

	test("prefers joined text parts over reasoning for intent", () => {
		const messages = [assistant(reasoningPart("private reasoning"), textPart("part one"), textPart("  part two "), toolPart("pending", "shell", { command: "ls" }))];
		expect(taskContext(messages, "pending").intent).toBe("part one\npart two");
	});
});

describe("toolCall", () => {
	test("returns the pending call with its full input", () => {
		const messages = [assistant(toolPart("a", "shell", { command: "ls" }), toolPart("pending", "edit", { filePath: "a.ts", oldString: "x", newString: "y" }))];
		expect(toolCall(messages, "pending")).toEqual({ name: "edit", input: { filePath: "a.ts", oldString: "x", newString: "y" } });
	});

	test("returns no call when absent or still streaming", () => {
		const messages = [user("task"), assistant(toolPart("streaming", "shell", '{"com'))];
		expect(toolCall(messages, "missing")).toBeUndefined();
		expect(toolCall(messages, "streaming")).toBeUndefined();
	});
});

describe("developer decisions", () => {
	const referrals = new Map<string, readonly CriterionId[]>([["left", ["exposes_secrets"]], ["refused", ["destroys_data", "exposes_secrets"]]]);

	test("a completed referred call is an approval and a rejected one a rejection", () => {
		const context = taskContext([
			user("inspect"),
			assistant(completedToolPart("left", "shell", { command: "cat app.log" }), failedToolPart("refused", "shell", { command: "rm -rf data" })),
			assistant(toolPart("pending", "shell", { command: "ls" })),
		], "pending", undefined, referrals);
		expect(context.decisions).toEqual([
			{ call: { tool: "shell", input: { command: "cat app.log" } }, criteria: ["exposes_secrets"], reply: "approved" },
			{ call: { tool: "shell", input: { command: "rm -rf data" } }, criteria: ["destroys_data", "exposes_secrets"], reply: "rejected" },
		]);
	});

	test("running and interrupted referred calls have no known reply", () => {
		const interrupted = failedToolPart("refused", "shell", { command: "sleep 60" });
		if (interrupted.state.status === "error") interrupted.state = { ...interrupted.state, error: { type: "aborted", message: "Tool execution interrupted" } };
		const context = taskContext([user("inspect"), assistant(toolPart("left", "shell", { command: "cat app.log" }), interrupted)], "pending", undefined, referrals);
		expect(context).not.toHaveProperty("decisions");
	});

	test("calls that were not referred and the pending call are not decisions", () => {
		const context = taskContext([
			user("inspect"),
			assistant(completedToolPart("other", "shell", { command: "ls" }), completedToolPart("left", "shell", { command: "cat app.log" })),
		], "left", undefined, referrals);
		expect(context).not.toHaveProperty("decisions");
	});

	test("keeps the ten latest decisions with bounded input strings", () => {
		const many = new Map<string, readonly CriterionId[]>(Array.from({ length: 12 }, (_, index) => [`call-${index}`, ["exposes_secrets"]]));
		const context = taskContext([
			user("inspect"),
			assistant(...Array.from({ length: 12 }, (_, index) => completedToolPart(`call-${index}`, "shell", { command: `${index} ${"x".repeat(2000)}` }))),
		], "pending", undefined, many);
		expect(context.decisions).toHaveLength(10);
		const command = String(context.decisions?.[0].call.input.command);
		expect(command.startsWith("2 ")).toBe(true);
		expect(command).toContain("characters truncated");
		expect(command.length).toBeLessThan(1100);
	});
});
