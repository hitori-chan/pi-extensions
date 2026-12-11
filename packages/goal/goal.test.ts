import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it, mock } from "node:test";
import {
	DEFAULT_CONFIG,
	errorText,
	findSnapshots,
	type GoalState,
	judgePrompt,
	MAX_CONDITION_CHARS,
	MESSAGE_TYPE,
	parseCommand,
	parseConfig,
	parseVerdict,
	progressLine,
	STATE_TYPE,
	startPrompt,
	statusText,
	usageText,
	verdictPrompt,
} from "./core.ts";
import { CONFIG_EVENT, type ConfigSection } from "@hitori-chan/pi-settings";
import goalExtension from "./index.ts";

// Never touch the real ~/.pi/agent/goal.json.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "goal-test-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const SETTINGS_FILE = join(AGENT_DIR, "settings.json");
process.on("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// core
// ---------------------------------------------------------------------------

const T0 = 1_700_000_000_000;
const state = (o: Partial<GoalState> = {}): GoalState => ({
	v: 1,
	id: "g1",
	condition: "tests pass",
	status: "active",
	createdAt: T0,
	startedAt: T0,
	evaluations: 0,
	...o,
});
const snap = (data: unknown) => ({ type: "custom", customType: STATE_TYPE, data });

describe("parseCommand", () => {
	it("recognizes status, clear aliases, and resume", () => {
		assert.deepEqual(parseCommand("  "), { kind: "status" });
		assert.deepEqual(parseCommand("status"), { kind: "status" });
		for (const w of ["clear", "stop", "off", "reset", "none", "cancel", "CLEAR"])
			assert.deepEqual(parseCommand(w), { kind: "clear" });
		assert.deepEqual(parseCommand("resume"), { kind: "resume" });
	});

	it("keeps the condition verbatim", () => {
		assert.deepEqual(parseCommand("  all tests pass "), { kind: "set", condition: "all tests pass" });
		assert.deepEqual(parseCommand("--turns 5 x"), { kind: "set", condition: "--turns 5 x" });
	});

	it("rejects oversized conditions", () => {
		assert.equal(parseCommand("x".repeat(MAX_CONDITION_CHARS + 1)).kind, "error");
		assert.equal(parseCommand("x".repeat(MAX_CONDITION_CHARS)).kind, "set");
	});
});

describe("findSnapshots", () => {
	const done = state({ id: "g0", status: "achieved" });
	it("returns the live goal and the newest finished one", () => {
		const r = findSnapshots([snap(done), { type: "message" }, snap(state())]);
		assert.equal(r.current?.id, "g1");
		assert.equal(r.lastFinished?.id, "g0");
	});
	it("treats a newest cleared/finished snapshot as no live goal", () => {
		assert.equal(findSnapshots([snap(state()), snap(state({ status: "cleared" }))]).current, null);
		assert.deepEqual(findSnapshots([snap(state()), snap(done)]), {
			current: null,
			lastFinished: done,
		});
		// an older active snapshot never comes back
		assert.equal(
			findSnapshots([snap(state()), snap(state({ id: "g2", status: "cleared" }))]).current,
			null,
		);
	});
	it("ignores foreign and malformed entries", () => {
		const r = findSnapshots([
			snap(state()),
			snap({ v: 2 }),
			{ type: "custom", customType: "other", data: state({ id: "x" }) },
		]);
		assert.equal(r.current?.id, "g1");
		assert.deepEqual(findSnapshots([]), { current: null, lastFinished: null });
	});
});

describe("parseVerdict", () => {
	it("parses plain and fenced JSON", () => {
		assert.deepEqual(parseVerdict('{"verdict":"met","reason":"npm test exited 0."}'), {
			verdict: "met",
			reason: "npm test exited 0.",
		});
		assert.equal(
			parseVerdict('```json\n{"verdict": "not_met", "reason": "x"}\n```')?.verdict,
			"not_met",
		);
	});
	it("ignores reasoning and takes the last valid object", () => {
		const text =
			'<think>{"verdict":"met","reason":"no"}</think>\nSo: {"verdict":"not met","reason":"no test output yet"}';
		assert.deepEqual(parseVerdict(text), { verdict: "not_met", reason: "no test output yet" });
		assert.equal(
			parseVerdict('{"verdict":"met","reason":"a"} {"verdict":"impossible","reason":"b {x}"}')
				?.verdict,
			"impossible",
		);
	});
	it("falls back to key/value prose", () => {
		assert.deepEqual(parseVerdict("Verdict: NOT_MET\nReason: the build was never run"), {
			verdict: "not_met",
			reason: "the build was never run",
		});
		assert.equal(parseVerdict('{"verdict":"met"}')?.reason, "(no reason given)");
	});
	it("rejects replies without a verdict", () => {
		for (const t of ["", "Looks great.", '{"verdict":"maybe","reason":"x"}'])
			assert.equal(parseVerdict(t), undefined);
	});
});

describe("parseConfig", () => {
	it("defaults unknown or invalid fields", () => {
		assert.deepEqual(parseConfig(undefined), DEFAULT_CONFIG);
		assert.deepEqual(
			parseConfig({
				thinking: "huge",
				stallTurns: 1.5,
				model: "nomodel",
				checkinMinutes: 99_999,
				maxTurns: "unlimited",
			}),
			{ ...DEFAULT_CONFIG, ignored: ["maxTurns", "thinking", "stallTurns", "checkinMinutes", "model"] },
		);
		assert.deepEqual(
			parseConfig({
				model: "cloud/small",
				thinking: "xhigh",
				stallTurns: 0,
				checkinMinutes: 0,
			}),
			{
				model: "cloud/small",
				thinking: "xhigh",
				stallTurns: 0,
				checkinMinutes: 0,
			},
		);
	});
});

describe("prompts", () => {
	it("carry the condition, the last verdict, and progress", () => {
		assert.match(
			startPrompt("C"),
			/^Goal: work until[\s\S]*<goal_condition>\nC\n<\/goal_condition>\n\nAfter each of your turns[\s\S]*show why and stop\.$/,
		);
		assert.match(
			startPrompt("C", { verdict: "not_met", reason: "R", at: 0, model: "m", ms: 0 }),
			/<\/goal_condition>\n\nLast verdict: not met — R\n\nAfter/,
		);
		assert.match(
			verdictPrompt("not_met", "C", 2, "R"),
			/^\[Goal not met — evaluation 2\] R\n\n<goal_condition>\nC\n/,
		);
		assert.equal(verdictPrompt("met", "C", 2, "R"), "[Goal achieved] R");
		assert.match(
			judgePrompt("C", "P"),
			/goal evaluator[\s\S]*<goal_condition>\nC\n[\s\S]*<progress>\nP\n/,
		);
		assert.equal(
			progressLine(state({ evaluations: 2 }), T0 + 125_000),
			"Evaluation 3 · 2m since the goal was set",
		);
	});
});

// ---------------------------------------------------------------------------
// wiring: index.ts against a fake pi
// ---------------------------------------------------------------------------

type Handler = (event: any, ctx: any) => any;

function harness(
	opts: {
		/** The "goal" key of settings.json, or the file's raw text. */
		config?: Record<string, unknown> | string;
		idle?: boolean;
		hasUI?: boolean;
		thinking?: string;
	} = {},
) {
	if (opts.config === undefined) rmSync(SETTINGS_FILE, { force: true });
	else
		writeFileSync(
			SETTINGS_FILE,
			typeof opts.config === "string" ? opts.config : JSON.stringify({ theme: "dark", goal: opts.config }),
		);
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const branch: any[] = [];
	const sent: { message: any; options: any }[] = [];
	const notes: string[] = [];
	const judgeCalls: { model: any; context: any; options: any }[] = [];
	let replies: (string | { tool: string } | (() => Promise<string>))[] = [];
	let status: string | undefined;
	// like the user's qwen: no "minimal"/"high"
	const session = {
		provider: "local",
		id: "big",
		api: "openai-completions",
		reasoning: true,
		thinkingLevelMap: { minimal: null, high: null, xhigh: "xhigh" },
		contextWindow: 200_000,
		maxTokens: 32_000,
	};
	const small = {
		provider: "cloud",
		id: "small",
		api: "openai-completions",
		reasoning: true,
		contextWindow: 16_000,
		maxTokens: 8_000,
	};
	const mid = { ...small, id: "mid", label: "preset", contextWindow: 32_000, maxTokens: 32_000 };
	const models = [session, small, mid];

	const channels = new Map<string, (data: unknown) => void>();
	/** What compaction kept: the active branch's context entries. */
	let contextEntries: any[] = [];
	const pi: any = {
		on: (name: string, h: Handler) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
		events: {
			on: (channel: string, h: (data: unknown) => void) => void channels.set(channel, h),
			emit: (channel: string, data: unknown) => channels.get(channel)?.(data),
		},
		registerCommand: (name: string, c: any) => void commands.set(name, c),
		registerMessageRenderer: () => {},
		appendEntry: (customType: string, data: unknown) =>
			void branch.push({ type: "custom", customType, data }),
		appendUsage: (record: any) =>
			void branch.push({ type: "usage", timestamp: new Date().toISOString(), ...record }),
		sendMessage: (message: any, options: any) => void sent.push({ message, options }),
		getThinkingLevel: () => opts.thinking ?? "off",
		getSettings: () => ({ transport: "sse" }),
	};
	const ctx: any = {
		hasUI: opts.hasUI ?? true,
		mode: "rpc",
		model: session,
		scopedModels: [],
		signal: undefined,
		ui: {
			notify: (t: string) => void notes.push(t),
			setStatus: (_k: string, t?: string) => void (status = t),
			confirm: async () => true,
			onTerminalInput: () => () => {},
			theme: { fg: (_c: string, t: string) => t },
		},
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "sid",
			buildContextEntries: () => contextEntries,
		},
		modelRegistry: {
			getAvailable: () => models,
			find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id),
			streamSimple: (model: any, context: any, options: any) => {
				judgeCalls.push({ model, context, options });
				const next = replies.shift() ?? "";
				return {
					result: async () => {
						const usage = { input: 40, output: 5, cacheRead: 9_000, cacheWrite: 10 };
						const reply = { provider: model.provider, model: model.id, usage };
						if (typeof next === "object")
							return {
								...reply,
								stopReason: "toolUse",
								content: [{ type: "toolCall", id: "c1", name: next.tool, arguments: {} }],
							};
						const text = typeof next === "function" ? await next() : next;
						return { ...reply, stopReason: "stop", content: [{ type: "text", text }] };
					},
				};
			},
		},
		getContextUsage: () => ({ tokens: 20_000 }),
		isIdle: () => opts.idle ?? true,
		waitForIdle: async () => {},
	};
	goalExtension(pi);

	const emit = async (name: string, event: any = {}) => {
		let result: any;
		for (const h of handlers.get(name) ?? []) result = (await h(event, ctx)) ?? result;
		return result;
	};
	const settle = (o: Partial<{ outcome: string; pending: unknown[] }> = {}) =>
		emit("agent_before_settle", {
			outcome: o.outcome ?? "completed",
			entries: [],
			continue: false,
			context: {
				pendingMessages: o.pending ?? [],
				llmMessages: [
					{ role: "system", content: "S" },
					{ role: "assistant", content: [] },
				],
			},
		});
	const verdict = (v: string, reason = "r") => JSON.stringify({ verdict: v, reason });
	return {
		ctx,
		branch,
		sent,
		notes,
		judgeCalls,
		emit,
		settle,
		/** What the tasks extension broadcasts. */
		tasksRunning: (count: number) =>
			pi.events.emit(
				"tasks:running",
				Array.from({ length: count }, (_, i) => ({
					id: `t${i}`,
					label: "npm run dev",
					file: `/tmp/t${i}.log`,
					startedAt: Date.now(),
				})),
			),
		/** An assistant message, as pi records it. */
		usage: (input: number, output: number, at = Date.now()) =>
			void branch.push({
				type: "message",
				message: { role: "assistant", timestamp: at, usage: { input, output, cacheRead: 0, cacheWrite: 0 } },
			}),
		verdict,
		events: pi.events,
		kept: (entries: any[]) => void (contextEntries = entries),
		status: () => status,
		reply: (...r: (string | { tool: string } | (() => Promise<string>))[]) => void (replies = r),
		/** /config's goal section, as the menu collects it. */
		configSection: () => {
			let section: ConfigSection | undefined;
			pi.events.emit(CONFIG_EVENT, (s: ConfigSection) => void (section = s));
			return section!;
		},
		goal: (args: string) => commands.get("goal")!.handler(args, ctx),
		turn: (tools: number) => emit("turn_end", { toolResults: Array(tools).fill({}) }),
		userPrompt: () => emit("message_end", { message: { role: "user" } }),
	};
}

describe("goal loop", () => {
	let h: ReturnType<typeof harness>;
	beforeEach(async () => {
		h = harness();
		await h.emit("session_start", { reason: "startup" });
	});

	it("/goal persists the goal and starts a turn", async () => {
		await h.goal("tests pass");
		assert.equal(h.branch.at(-1).data.status, "active");
		assert.equal(h.branch.at(-1).data.condition, "tests pass");
		assert.equal(h.sent[0].message.customType, MESSAGE_TYPE);
		assert.match(h.sent[0].message.content, /^Goal: work until/);
		assert.deepEqual(h.sent[0].options, { triggerTurn: true });
		assert.match(h.status() ?? "", /^◎ \/goal active \(\d+s\)$/);
	});

	it("steers the directive into a running agent", async () => {
		h = harness({ idle: false });
		await h.goal("tests pass");
		assert.deepEqual(h.sent[0].options, { deliverAs: "steer" });
	});

	it("not met → verdict + continue; met → achieved, loop ends", async () => {
		await h.goal("tests pass");
		h.reply(h.verdict("not_met", "run the tests"));
		await h.turn(2);
		const r1 = await h.settle();
		assert.equal(r1.continue, true);
		assert.equal(r1.entries[0].data.evaluations, 1);
		assert.match(r1.entries[1].content, /^\[Goal not met — evaluation 1\] run the tests/);

		// the judge sees the worker's exact context plus one user turn, tools off
		const call = h.judgeCalls[0];
		assert.equal(call.context.messages.length, 3);
		assert.equal(call.context.messages[2].role, "user");
		assert.match(
			call.context.messages[2].content,
			/goal evaluator[\s\S]*Evaluation 1 · /,
		);
		// the agent's own request: no tool_choice or output limit, the session's thinking level
		assert.equal(call.options.toolChoice, undefined);
		assert.equal(call.options.maxTokens, undefined);
		assert.equal(call.options.reasoning, undefined);
		assert.equal(call.options.transport, "sse");

		h.reply(h.verdict("met", "tests passed"));
		await h.turn(1);
		const r2 = await h.settle();
		assert.equal(r2.continue, undefined);
		assert.equal(r2.entries[0].data.status, "achieved");
		assert.equal(h.status(), undefined);
		// no goal: nothing more to judge
		assert.equal(await h.settle(), undefined);
		await h.goal("");
		assert.match(h.notes.at(-1)!, /Goal achieved: tests pass\n2 evaluations/);
	});

	it("impossible ends the goal as failed", async () => {
		await h.goal("host answers");
		h.reply(h.verdict("impossible", "hostname does not resolve"));
		const r = await h.settle();
		assert.equal(r.continue, undefined);
		assert.equal(r.entries[0].data.status, "failed");
		assert.match(r.entries[1].content, /^\[Goal stopped: impossible\]/);
	});

	it("holds after 3 goal-driven turns without tool use; a prompt releases into a fresh window", async () => {
		await h.goal("tests pass"); // starts the first goal-driven turn
		h.reply(...Array(3).fill(h.verdict("not_met")));
		for (let i = 0; i < 2; i++) {
			await h.turn(0);
			assert.equal((await h.settle()).continue, true);
		}
		await h.turn(0);
		const held = await h.settle();
		assert.equal(held.continue, undefined);
		assert.equal(held.entries.length, 2); // the verdict is still recorded
		assert.match(h.status() ?? "", /^◎ \/goal held \(\d+s\)$/);
		assert.equal(h.notes.length, 0); // announced only once the run settles…
		await h.emit("agent_settled", { aborted: false });
		assert.match(h.notes.at(-1)!, /^Goal held: 3 turns in a row/); // …after the verdict is on screen
		assert.equal(await h.settle(), undefined); // held: no judging

		await h.userPrompt();
		assert.match(h.status() ?? "", /^◎ \/goal active \(\d+s\)$/);
		h.reply(h.verdict("not_met"));
		assert.equal((await h.settle()).continue, true);
	});

	it("tool use resets the stall count", async () => {
		await h.goal("tests pass");
		h.reply(...Array(6).fill(h.verdict("not_met")));
		await h.turn(1); // the turn the directive started
		await h.settle();
		for (const tools of [0, 0, 1, 0, 0]) {
			await h.turn(tools);
			assert.equal((await h.settle()).continue, true, `tools=${tools}`);
		}
	});

	it("has no turn limit", async () => {
		await h.goal("tests pass");
		h.reply(...Array(60).fill(h.verdict("not_met")));
		for (let i = 0; i < 60; i++) {
			await h.turn(1);
			assert.equal((await h.settle()).continue, true, `evaluation ${i + 1}`);
		}
		assert.match(h.status() ?? "", /^◎ \/goal active \(\d+s\)$/);
		await h.goal("");
		assert.match(h.notes.at(-1)!, /\n60 evaluations ·/);
	});

	it("holds after a judge failure (one retry) and on errors; skips aborts and queued input", async () => {
		await h.goal("tests pass");
		h.reply("I think it's fine", "");
		const r = await h.settle();
		assert.deepEqual(r, { entries: [] });
		assert.equal(h.judgeCalls.length, 2);
		assert.match(h.status() ?? "", /^◎ \/goal held/);

		await h.userPrompt();
		assert.deepEqual(await h.settle({ outcome: "error" }), { entries: [] });
		await h.goal("");
		assert.match(h.notes.at(-1)!, /^Goal held \(the last model request failed\)/);

		await h.userPrompt();
		assert.equal(await h.settle({ outcome: "aborted" }), undefined);
		assert.equal(await h.settle({ pending: [{}] }), undefined);
		assert.equal(h.judgeCalls.length, 2);
	});

	it("while background tasks run, judges after tool use at most every 10 minutes, without starting a turn", async () => {
		mock.timers.enable({ apis: ["Date"], now: T0 });
		try {
			await h.goal("build passes");
			h.tasksRunning(1);
			assert.match(h.status() ?? "", /^◎ \/goal waiting on 1 task \(\d+s\)$/);
			assert.equal(await h.settle(), undefined); // no tool use yet
			assert.equal(h.judgeCalls.length, 0);

			await h.turn(1);
			h.reply(h.verdict("not_met", "the build is still running"));
			const r = await h.settle();
			assert.equal(r.continue, undefined); // the task's report starts the next turn
			assert.equal(r.entries[1].details.tasks, 1);
			assert.equal(h.judgeCalls.length, 1);

			await h.turn(1);
			mock.timers.tick(9 * 60_000);
			assert.equal(await h.settle(), undefined); // judged less than 10 minutes ago
			mock.timers.tick(60_000);
			h.reply(h.verdict("met", "the dev server answers"));
			assert.equal((await h.settle()).entries[0].data.status, "achieved"); // a long-lived task doesn't block it
		} finally {
			mock.timers.reset();
		}
	});

	it("judges and continues as usual once no tasks run", async () => {
		await h.goal("build passes");
		h.tasksRunning(1);
		await h.turn(1);
		h.tasksRunning(0); // its report starts the next turn
		h.reply(h.verdict("not_met", "run the tests"));
		assert.equal((await h.settle()).continue, true);
	});

	it("checks in after 30m, 1h, and 2h of waiting on tasks, at most three times between prompts", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			await h.goal("dev server answers");
			h.tasksRunning(2);
			const checkins = () => h.sent.filter((s) => s.message.details.kind === "checkin");
			for (const [minutes, before] of [
				[30, 0],
				[60, 1],
				[120, 2],
			]) {
				await h.settle(); // deferred: arms the next check-in
				mock.timers.tick(minutes * 60_000 - 1);
				assert.equal(checkins().length, before, `${minutes}m not yet`);
				mock.timers.tick(1);
				assert.equal(checkins().length, before + 1, `after ${minutes}m`);
			}
			await h.settle();
			mock.timers.tick(10 * 60 * 60_000);
			assert.equal(checkins().length, 3); // capped until the next prompt
			const [first] = checkins();
			assert.deepEqual(first.options, { triggerTurn: true });
			assert.doesNotMatch(first.message.content, /last check-in/);
			assert.match(checkins()[2].message.content, /This is the last check-in until the user's next prompt\./);
			assert.match(
				first.message.content,
				/^\[Goal check-in\] The goal is evaluated once no background tasks are running\. Still running:\n- t0 \(\d+s\): npm run dev · output: \/tmp\/t0\.log\n- t1/,
			);
			assert.match(first.message.content, /<goal_condition>\ndev server answers\n/);

			await h.userPrompt(); // a prompt allows three more
			await h.settle();
			await h.emit("agent_start");
			mock.timers.tick(30 * 60_000); // activity cancels the pending check-in
			assert.equal(checkins().length, 3);
			await h.settle();
			h.tasksRunning(0); // and so does the last task ending
			mock.timers.tick(30 * 60_000);
			assert.equal(checkins().length, 3);
			h.tasksRunning(1);
			await h.settle();
			await h.emit("session_shutdown");
			mock.timers.tick(30 * 60_000);
			assert.equal(checkins().length, 3);
		} finally {
			mock.timers.reset();
		}
	});

	it("checkinMinutes sets the first check-in; 0 turns them off", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			for (const [minutes, expected] of [
				[1, 1],
				[0, 0],
			]) {
				h = harness({ config: { checkinMinutes: minutes } });
				await h.emit("session_start", { reason: "startup" });
				await h.goal("dev server answers");
				h.tasksRunning(1);
				await h.settle();
				mock.timers.tick(60_000);
				const sent = h.sent.filter((s) => s.message.details.kind === "checkin").length;
				assert.equal(sent, expected, `checkinMinutes ${minutes}`);
				await h.emit("session_shutdown");
			}
		} finally {
			mock.timers.reset();
		}
	});

	it("ticks the footer's time each second in the first minute, then every 30 s", async () => {
		mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
		try {
			await h.goal("tests pass");
			assert.equal(h.status(), "◎ /goal active (0s)");
			mock.timers.tick(5_000);
			assert.equal(h.status(), "◎ /goal active (5s)");
			mock.timers.tick(60_000);
			assert.equal(h.status(), "◎ /goal active (1m)");
			mock.timers.tick(150_000);
			assert.equal(h.status(), "◎ /goal active (3m)");
			await h.goal("clear");
			assert.equal(h.status(), undefined);
		} finally {
			mock.timers.reset();
		}
	});

	it("restarts nothing once the session shuts down", async () => {
		await h.goal("tests pass");
		await h.emit("session_shutdown");
		const calls: unknown[] = [];
		h.ctx.ui.setStatus = (...args: unknown[]) => void calls.push(args);
		h.tasksRunning(0); // the tasks extension's own shutdown broadcasts after this one
		assert.deepEqual(calls, []); // no footer refresh, so no timer on the stale context
	});

	it("judges as a side request and counts the evaluator's tokens", async () => {
		await h.goal("tests pass");
		h.reply(h.verdict("not_met"), h.verdict("not_met"));
		await h.settle();
		await h.settle();
		assert.equal(h.judgeCalls[0].options.disableContinuation, true);
		assert.equal(h.judgeCalls[0].options.sessionId, "sid");
		// Each request is in the session's totals, as the evaluator's.
		const recorded = h.branch.filter((e: any) => e.type === "usage");
		assert.equal(recorded.length, 2);
		assert.deepEqual(
			{ ...recorded[0], timestamp: undefined },
			{ type: "usage", timestamp: undefined, kind: "goal", provider: "local", model: "big", note: "evaluator", usage: { input: 40, output: 5, cacheRead: 9_000, cacheWrite: 10 } },
		);
		await h.goal("");
		assert.match(h.notes.at(-1)!, /Evaluator: local\/big · thinking off · ↑100 ↓10 R18k tokens/);
		await h.settle({ outcome: "error" }); // held
		await h.userPrompt(); // released into a new window: counters and spend reset
		await h.goal("");
		assert.match(h.notes.at(-1)!, /Evaluator: local\/big · thinking off$/m);
		h.reply(h.verdict("met", "done"));
		await h.settle();
		await h.goal(""); // finished: the evaluator that judged it, and what it spent
		assert.match(h.notes.at(-1)!, /^Goal achieved: tests pass[\s\S]*\nEvaluator: local\/big · ↑50 ↓5 R9.0k tokens$/);
	});

	it("restates the condition when compaction dropped every message carrying it", async () => {
		await h.goal("tests pass");
		const directive = h.sent[0].message;
		h.kept([{ type: "custom_message", customType: MESSAGE_TYPE, content: directive.content }]);
		await h.emit("session_compact", {});
		assert.equal(h.sent.length, 1); // still in context
		h.kept([{ type: "compaction", summary: "…" }]);
		await h.emit("session_compact", {});
		const reminder = h.sent[1];
		assert.equal(reminder.message.details.kind, "reminder");
		assert.match(reminder.message.content, /^\[Goal active\] Keep working[\s\S]*<goal_condition>\ntests pass\n<\/goal_condition>$/);
		assert.deepEqual(reminder.options, { triggerTurn: false });
	});

	it("puts its status at the footer's right end", async () => {
		const parts: unknown[] = [];
		h.events.emit("footer:collect", (part: unknown) => void parts.push(part));
		assert.deepEqual(parts, [{ right: ["goal"] }]);
	});

	it("/goal shows the tokens spent since the goal was set", async () => {
		h.usage(5_000, 100, 0); // before the goal
		await h.goal("tests pass");
		h.usage(12_000, 800);
		h.usage(1_500, 450);
		// A subagent's usage counts; the evaluator's is its own line.
		const usage = (kind: string, input: number, output: number) =>
			h.branch.push({ type: "usage", kind, timestamp: new Date().toISOString(), usage: { input, output, cacheRead: 0, cacheWrite: 0 } });
		usage("subagent", 2_000, 50);
		usage("goal", 90_000, 9_000);
		// As in pi's footer: what tools report on their results, and summaries.
		const used = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
		const at = new Date().toISOString();
		h.branch.push({ type: "message", message: { role: "toolResult", timestamp: Date.now(), usage: used(1_000, 100) } });
		h.branch.push({ type: "message", message: { role: "toolResult", timestamp: Date.now() } });
		h.branch.push({ type: "compaction", timestamp: at, usage: used(2_500, 300) });
		h.branch.push({ type: "branch_summary", timestamp: at, usage: used(1_000, 100) });
		await h.goal("");
		assert.match(h.notes.at(-1)!, /0 evaluations · 0s · ↑20k ↓1\.8k tokens/);
	});

	it("drops the verdict when the goal is cleared while judging", async () => {
		await h.goal("tests pass");
		let resolve!: (t: string) => void;
		h.reply(() => new Promise<string>((r) => (resolve = r)));
		const pending = h.settle();
		await new Promise((r) => setImmediate(r));
		await h.goal("clear");
		resolve(h.verdict("not_met"));
		assert.equal(await pending, undefined);
		assert.equal(h.branch.findLast((e: any) => e.type === "custom").data.status, "cleared");
		assert.equal(h.branch.at(-1).type, "usage"); // the evaluator's request still counts
		assert.match(h.sent.at(-1)!.message.content, /Goal cleared by the user/);
	});

	it("drops the verdict when the goal is replaced while judging", async () => {
		await h.goal("old goal");
		let resolve!: (t: string) => void;
		h.reply(() => new Promise<string>((r) => (resolve = r)));
		const pending = h.settle();
		await new Promise((r) => setImmediate(r));
		await h.goal("new goal"); // confirm() → true
		resolve(h.verdict("met"));
		assert.equal(await pending, undefined);
		assert.equal(h.branch.findLast((e: any) => e.type === "custom").data.condition, "new goal");
		assert.match(h.status() ?? "", /^◎ \/goal active \(\d+s\)$/);
	});

	it("restores an active goal with fresh counters, and none after clear", async () => {
		await h.goal("tests pass");
		h.reply(h.verdict("not_met"));
		await h.settle();
		await h.emit("session_start", { reason: "resume" });
		assert.match(h.notes.at(-1)!, /Goal restored: tests pass/);
		assert.match(h.status() ?? "", /^◎ \/goal active \(\d+s\)$/);
		await h.goal("clear");
		await h.emit("session_start", { reason: "resume" });
		assert.equal(h.status(), undefined);
	});

	it("uses the configured evaluator when it fits, else the session model", async () => {
		h = harness({ config: { model: "cloud/small", thinking: "low" } });
		await h.emit("session_start", { reason: "startup" });
		await h.goal("tests pass");
		h.reply(h.verdict("not_met"));
		h.ctx.getContextUsage = () => ({ tokens: 1_000 });
		await h.settle();
		assert.equal(h.judgeCalls[0].model.id, "small");
		assert.equal(h.judgeCalls[0].options.reasoning, "low");
		assert.match(h.status() ?? "", /^◎ \/goal active \(\d+s\)$/);

		h.reply(h.verdict("not_met"));
		h.ctx.getContextUsage = () => ({ tokens: 12_000 }); // + headroom > 16k window
		await h.settle();
		assert.equal(h.judgeCalls[1].model.id, "big");
		assert.match(h.notes.at(-1)!, /too small a context window/);
	});

	it("reserves the full reply budget when checking that the evaluator fits", async () => {
		// 20k context + prompt + 2k reply fits a 32k window; + 16k of reasoning does not
		for (const [thinking, judged] of [
			["off", "mid"],
			["low", "big"],
		]) {
			h = harness({ config: { model: "cloud/mid", thinking } });
			await h.emit("session_start", { reason: "startup" });
			await h.goal("tests pass");
			h.reply(h.verdict("not_met"));
			await h.settle();
			assert.equal(h.judgeCalls[0].model.id, judged, thinking);
		}
		assert.match(h.notes.at(-1)!, /cloud\/mid has too small a context window/);
	});

	it("clamps the thinking effort to what the evaluator supports", async () => {
		h = harness({ config: { thinking: "high" } }); // the session model has no "high"
		await h.emit("session_start", { reason: "startup" });
		await h.goal("tests pass");
		h.reply(h.verdict("not_met"));
		await h.settle();
		assert.equal(h.judgeCalls[0].options.reasoning, "xhigh");
		assert.equal(h.judgeCalls[0].options.maxTokens, undefined);
		await h.goal("");
		assert.match(h.notes.at(-1)!, /Evaluator: local\/big · thinking xhigh/);
	});

	it("names config keys it ignores", async () => {
		h = harness({ config: { stallTurns: 2, maxTurns: "unlimited" } });
		await h.emit("session_start", { reason: "startup" });
		assert.match(h.notes.at(-1)!, /^goal: settings\.json "goal": ignored maxTurns$/);
	});

	it("honors stallTurns 0; warns on a broken config file", async () => {
		h = harness({ config: { stallTurns: 0 } });
		await h.emit("session_start", { reason: "startup" });
		await h.goal("tests pass");
		h.reply(...Array(6).fill(h.verdict("not_met")));
		await h.settle();
		for (let i = 0; i < 5; i++) {
			await h.turn(0);
			assert.equal((await h.settle()).continue, true);
		}

		h = harness({ config: "{ not json" });
		await h.emit("session_start", { reason: "startup" });
		assert.match(h.notes.at(-1)!, /^goal: .*settings\.json: .*JSON/);
	});

	it("/goal resume restarts the loop; status and errors report", async () => {
		await h.goal("resume");
		assert.match(h.notes.at(-1)!, /No goal set/);
		await h.goal("x".repeat(MAX_CONDITION_CHARS + 1));
		assert.match(h.notes.at(-1)!, /the limit is 4000/);
		await h.goal("tests pass");
		await h.goal("resume");
		assert.match(h.sent.at(-1)!.message.content, /^Goal: work until/);
		assert.equal(h.sent.at(-1)!.message.details.kind, "resume");
	});
});

describe("evaluator request", () => {
	it("repeats the session's thinking level unless one is configured", async () => {
		let h = harness({ thinking: "xhigh" });
		await h.emit("session_start", { reason: "startup" });
		await h.goal("tests pass");
		h.reply(h.verdict("not_met"));
		await h.settle();
		assert.equal(h.judgeCalls[0].options.reasoning, "xhigh");
		assert.equal(h.judgeCalls[0].options.disableContinuation, true);

		h = harness({ thinking: "xhigh", config: { thinking: "off" } });
		await h.emit("session_start", { reason: "startup" });
		await h.goal("tests pass");
		h.reply(h.verdict("not_met"));
		await h.settle();
		assert.equal(h.judgeCalls[0].options.reasoning, undefined);
	});

	it("retries a tool call with tools off, counting both replies", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" });
		await h.goal("tests pass");
		h.reply({ tool: "bash" }, h.verdict("not_met", "no test output"));
		const r = await h.settle();
		assert.equal(r.continue, true);
		assert.equal(h.judgeCalls[0].options.toolChoice, undefined);
		assert.equal(h.judgeCalls[1].options.toolChoice, "none");
		assert.deepEqual(r.entries[0].data.judge, { input: 100, output: 10, cacheRead: 18_000, cost: 0 });
	});

	it("names the provider's error when the loop is held on one", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" });
		await h.goal("tests pass");
		h.branch.push({
			type: "message",
			message: {
				role: "assistant",
				stopReason: "error",
				errorMessage:
					'400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
			},
		});
		await h.settle({ outcome: "error" });
		await h.emit("agent_settled", { aborted: false });
		assert.match(
			h.notes.at(-1)!,
			/^Goal held: the model request failed \(Your credit balance is too low to access the Anthropic API\.\)/,
		);
	});

	it("pi -p prints how the loop ended", async () => {
		const h = harness({ hasUI: false });
		h.ctx.mode = "print";
		await h.emit("session_start", { reason: "startup" });
		const run = async (args: string, loop: () => Promise<unknown>) => {
			const out: string[] = [];
			const write = process.stderr.write;
			h.ctx.waitForIdle = loop;
			process.stderr.write = ((chunk: string) => (out.push(chunk), true)) as typeof write;
			try {
				await h.goal(args);
			} finally {
				process.stderr.write = write;
			}
			return out.join("");
		};
		const held = await run("tests pass", async () => {
			h.branch.push({ type: "message", message: { role: "assistant", stopReason: "error", errorMessage: "503 overloaded" } });
			await h.settle({ outcome: "error" });
		});
		assert.match(held, /^◎ Goal held after 0 evaluations, \d+s: the model request failed \(503 overloaded\)\n$/);

		h.reply(h.verdict("met", "cat shows done"));
		const met = await run("resume", () => h.settle());
		assert.match(met, /^✓ Goal achieved after 1 evaluation, \d+s: cat shows done\n$/);
	});
});

describe("/config", () => {
	it("keeps the old value when the save fails, and says when a trusted project's value wins", async () => {
		const broken = harness({ config: "{ not json" });
		await broken.emit("session_start", { reason: "startup" });
		const thinkingOf = (h: ReturnType<typeof harness>) => h.configSection().items().find((i) => i.id === "thinking")!;
		assert.throws(() => thinkingOf(broken).set("high"), /JSON/); // /config shows "Could not save"
		assert.equal(thinkingOf(broken).value, "session");

		const h = harness({ config: {} });
		const cwd = mkdtempSync(join(tmpdir(), "goal-project-"));
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ goal: { thinking: "low" } }));
		h.ctx.cwd = cwd;
		h.ctx.isProjectTrusted = () => true;
		try {
			await h.emit("session_start", { reason: "startup" });
			assert.equal(thinkingOf(h).value, "low");
			assert.match(
				thinkingOf(h).set("high") as string,
				/^Saved to settings\.json, but .*\/\.pi\/settings\.json sets goal\.thinking for this project, and that wins here\.$/,
			);
			assert.equal(thinkingOf(h).value, "low"); // what applies
			assert.deepEqual(JSON.parse(readFileSync(SETTINGS_FILE, "utf8")).goal, { thinking: "high" });
			assert.equal(h.configSection().items().find((i) => i.id === "stallTurns")!.set("5"), undefined);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("lists the goal settings and saves changes to settings.json, dropping defaults", async () => {
		const h = harness({ config: {} });
		await h.emit("session_start", { reason: "startup" });
		const items = h.configSection().items();
		assert.deepEqual(
			items.map((i) => [i.id, i.value]),
			[
				["model", "session model"],
				["thinking", "session"],
				["stallTurns", "3"],
				["checkinMinutes", "30m"],
			],
		);
		const byId = (id: string) => h.configSection().items().find((i) => i.id === id)!;
		byId("stallTurns").set("5");
		byId("checkinMinutes").set("off");
		byId("model").set("cloud/small");
		const file = () => JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
		assert.deepEqual(file(), { theme: "dark", goal: { stallTurns: 5, checkinMinutes: 0, model: "cloud/small" } });
		assert.equal(byId("stallTurns").value, "5");
		assert.deepEqual(
			byId("model").choices!().map((c) => [c.value, c.description]),
			[
				["", "The agent's own model (recommended)"],
				["local/big", "200k context"],
				["cloud/small", "16k context"],
				["cloud/mid", "preset · 32k context"],
			],
		);

		byId("stallTurns").set("3");
		byId("checkinMinutes").set("30m");
		byId("model").set("");
		assert.deepEqual(file(), { theme: "dark" });
	});

	it("warns about a leftover goal.json", async () => {
		const legacy = join(AGENT_DIR, "goal.json");
		writeFileSync(legacy, "{}");
		try {
			const h = harness();
			await h.emit("session_start", { reason: "startup" });
			assert.match(h.notes.at(-1)!, /goal\.json is no longer read; its keys go under "goal" in settings\.json/);
		} finally {
			rmSync(legacy);
		}
	});
});

describe("formatting", () => {
	it("footer, usage, and provider errors", () => {
		assert.equal(statusText("active", 27 * 60_000), "◎ /goal active (27m)");
		assert.equal(statusText("waiting", 90_000, 2), "◎ /goal waiting on 2 tasks (1m)");
		assert.equal(statusText("held", 4 * 3_600_000, 0), "◎ /goal held (4h)");
		assert.equal(usageText({ input: 1200, output: 80, cacheRead: 450_000, cost: 0.0412 }), "↑1.2k ↓80 R450k $0.04");
		assert.equal(usageText({ input: 5, output: 1 }), "↑5 ↓1");
		assert.equal(errorText('429 {"error":{"message":"Rate \\"limited\\""}}'), 'Rate "limited"');
		assert.equal(errorText("Connection error."), "Connection error.");
		// OpenRouter: the upstream provider's error, as pi recorded one.
		const openrouter =
			'429: {"message":"Provider returned error","code":429,"metadata":{"raw":"google/gemma-4-31b-it:free is temporarily rate-limited upstream.","provider_name":"Google AI Studio"}}';
		assert.equal(errorText(openrouter), "google/gemma-4-31b-it:free is temporarily rate-limited upstream.");
		const nested = '400 {"error":{"message":"Provider returned error","metadata":{"raw":"{\\"error\\":{\\"message\\":\\"context too long\\"}}"}}}';
		assert.equal(errorText(nested), "context too long");
		assert.equal(errorText('500 {"error":{"message":"cut off'), '500 {"error":{"message":"cut off');
		assert.equal(errorText('500 {"error":{"message":"Overloaded", "x": [1,'), "Overloaded");
	});
});
