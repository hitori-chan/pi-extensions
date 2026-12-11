import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { clean, clip, LineSplitter, Log, MESSAGE_TYPE, noticeText, optionalArg, RUNNING_EVENT } from "./core.ts";
import { lastText, type Stub, startStub } from "../../test/stub.ts";
import { CONFIG_EVENT, FOOTER_EVENT } from "@hitori-chan/pi-settings";
import { AgentRun } from "./agent.ts";
import tasksExtension from "./index.ts";

// Task logs and pi's own bash temp files land here, not in the real tmpdir.
const WORK = mkdtempSync(join(tmpdir(), "tasks-test-"));
process.env.TMPDIR = WORK;
// settings.json (tasks.panel) and agents/ come from here, not ~/.pi/agent.
const AGENT_DIR = join(WORK, "agent");
mkdirSync(AGENT_DIR);
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const SETTINGS_FILE = join(AGENT_DIR, "settings.json");
process.on("exit", () => rmSync(WORK, { recursive: true, force: true }));
initTheme("dark");

async function waitFor<T>(check: () => T | undefined | false, ms = 5000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 20));
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** PIDs a command wrote to `file`, one per line. */
const pids = (file: string, count: number) =>
	waitFor(() => {
		const list = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
		return list.length >= count && list.map(Number);
	});

describe("core", () => {
	it("Log buffers until persisted, then writes through; tails clean lines", () => {
		const path = join(WORK, "log", "a.log");
		const log = new Log(path);
		log.write(Buffer.from("one\ntwo\n"));
		assert.equal(existsSync(path), false);
		assert.equal(log.tail(1, 100), "two");
		log.persist();
		log.write(Buffer.from("\x1b[32mthree\x1b[0m\n50%\r100%\n"));
		log.close();
		assert.equal(readFileSync(path, "utf8"), "one\ntwo\n\x1b[32mthree\x1b[0m\n50%\r100%\n");
		assert.equal(log.tail(2, 100), "three\n100%");
		assert.equal(log.tail(10, 6), "…\n100%");
		log.discard();
		assert.equal(existsSync(path), false);
		log.write(Buffer.alloc(2 << 20, "x")); // late output after the command returned
		assert.equal(existsSync(path), false);
	});

	it("optionalArg drops what models put in fields they mean to leave empty", () => {
		for (const v of [undefined, null, "", "  ", "none", "None", "null", "default", "n/a"]) assert.equal(optionalArg(v), undefined);
		assert.equal(optionalArg(" scout "), "scout");
		assert.equal(optionalArg("default", (v) => v === "default"), "default"); // a real agent named "default"
		assert.equal(optionalArg("general-purpose", () => false, ["general-purpose"]), undefined);
	});

	it("AgentRun counts tool calls and keeps the latest activity", () => {
		const written: string[] = [];
		const run = new AgentRun((l) => void written.push(l));
		const ev = (e: any) => run.push(`${JSON.stringify(e)}\n`);
		ev({ type: "tool_execution_start", toolName: "read", args: { path: "src/a.ts" } });
		ev({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test\n--watch" } });
		assert.equal(run.tools, 2);
		assert.equal(run.activity, "bash npm test --watch");
		ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "All green.\nDone." }], usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { total: 0 } } } });
		assert.equal(run.activity, "All green. Done.");
		assert.equal(run.turns, 1);
		assert.deepEqual(run.recent, ["→ read src/a.ts", "→ bash npm test --watch", "All green. Done."]);
	});

	it("AgentRun counts what the child's /session counts, by model", () => {
		const run = new AgentRun(() => {});
		const ev = (e: any) => run.push(`${JSON.stringify(e)}\n`);
		const u = (input: number, output: number, total = 0) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total } });
		ev({ type: "message_end", message: { role: "assistant", provider: "p", model: "m", content: [], usage: u(100, 10, 0.5) } });
		ev({ type: "message_end", message: { role: "toolResult", content: [], usage: u(20, 2, 0.1) } });
		ev({ type: "message_end", message: { role: "toolResult", content: [] } });
		ev({ type: "compaction_end", reason: "threshold", result: { summary: "…", usage: u(30, 3) }, aborted: false });
		ev({ type: "compaction_end", reason: "manual", aborted: true });
		ev({ type: "entry_appended", entry: { type: "usage", kind: "goal", provider: "q", model: "judge", usage: u(5, 1, 0.2) } });
		ev({ type: "entry_appended", entry: { type: "custom", customType: "x", data: {} } });
		assert.equal(run.turns, 1);
		assert.deepEqual([run.usage.input, run.usage.output, run.usage.cost.total.toFixed(2)], [155, 16, "0.80"]);
		assert.deepEqual(
			[...run.byModel.values()].map((b) => [b.provider, b.model, b.usage.input, b.usage.output]),
			[
				["p", "m", 100, 10],
				["Tools", "summaries", 50, 5],
				["q", "judge", 5, 1],
			],
		);
	});

	it("Log spills a large foreground output to disk and survives write errors", () => {
		const path = join(WORK, "big.log");
		const log = new Log(path);
		log.write(Buffer.alloc(2 << 20, "x"));
		assert.ok(existsSync(path));
		log.discard();
		const broken = new Log("/proc/nope/x.log");
		broken.persist();
		broken.write(Buffer.from("x"));
		assert.match(broken.error ?? "", /ENOENT|EACCES/);
	});

	it("Log.lines reads a bounded tail for scrolling; append keeps a transcript", () => {
		const path = join(WORK, "scroll.log");
		const log = new Log(path);
		log.persist();
		log.write(Buffer.from("first\nsecond\nthird\n"));
		assert.deepEqual(log.lines(), { lines: ["first", "second", "third"], partial: false });
		assert.deepEqual(log.lines(10), { lines: ["third"], partial: true }); // the cut line is dropped
		log.close();
		const more = new Log(path, { append: true });
		more.persist();
		more.write(Buffer.from("fourth\n"));
		more.close();
		assert.equal(readFileSync(path, "utf8"), "first\nsecond\nthird\nfourth\n");
		assert.equal(more.size, 26);
	});

	it("clip keeps both ends of a long command", () => {
		assert.equal(clip("npm run build && npm test", 100), "npm run build && npm test");
		assert.equal(clip("aaaaabbbbbccccc", 7), "aaa…ccc");
	});

	it("clean strips escapes and keeps redrawn lines' last state", () => {
		assert.equal(clean("\x1b]0;title\x07a\x1b[1;31mb\x1b[0m\r\nx\ry"), "ab\ny");
	});

	it("LineSplitter keeps unfinished lines for later", () => {
		const s = new LineSplitter();
		assert.deepEqual(s.push("a\nb"), ["a"]);
		assert.deepEqual(s.push("c\n\nd"), ["bc", ""]);
		assert.deepEqual(s.end(), ["d"]);
		assert.deepEqual(s.end(), []);
	});

	it("noticeText for task ends, monitor events, and monitor ends", () => {
		const end = {
			kind: "end" as const,
			id: "abc123",
			command: "npm test",
			outcome: "exited with code 1",
			ok: false,
			ms: 65_000,
			file: "/tmp/x.log",
			tail: "FAIL",
		};
		assert.equal(
			noticeText(end),
			"[Background task abc123 exited with code 1 after 1m 5s]\n$ npm test\nFAIL\n\nFull output: /tmp/x.log",
		);
		assert.equal(
			noticeText({ ...end, description: "errors in app.log", tail: "", events: 1 }),
			"[Monitor abc123: errors in app.log — exited with code 1 after 1m 5s, 1 event]\nOutput: /tmp/x.log",
		);
		assert.equal(
			noticeText({ kind: "event", id: "abc123", description: "d", lines: ["x", "y"], more: 2 }),
			"[Monitor abc123: d]\nx\ny\n(2 more lines in the output file)",
		);
		assert.equal(
			noticeText({ ...end, description: "d", tail: "", events: 2, lines: ["last"] }),
			"[Monitor abc123: d — exited with code 1 after 1m 5s, 2 events]\nlast\nOutput: /tmp/x.log",
		);
		assert.equal(
			noticeText({
				...end,
				description: "find the bug",
				outcome: "completed",
				ok: true,
				tail: "",
				agent: { report: "It is in parse().", turns: 3, input: 12_300, output: 450 },
			}),
			"[Agent abc123: find the bug — completed after 1m 5s, 3 turns, ↑12k ↓450 tokens]\nIt is in parse().\n\nTranscript: /tmp/x.log",
		);
	});
});

type Handler = (event: any, ctx: any) => any;

function harness(mode = "tui") {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const sent: { message: any; options: any }[] = [];
	const broadcasts: any[][] = [];
	const channels = new Map<string, ((data: any) => void)[]>();
	const notes: string[] = [];
	const usage: any[] = [];
	let status: string | undefined;
	let working: string | undefined;
	let input: ((data: string) => any) | undefined;
	let view: any;
	let footers = 0;
	const pi: any = {
		on: (name: string, h: Handler) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerTool: (t: any) => void tools.set(t.name, t),
		registerCommand: (name: string, c: any) => void commands.set(name, c),
		registerMessageRenderer: () => {},
		sendMessage: (message: any, options: any) => void sent.push({ message, options }),
		appendUsage: (record: any) => void usage.push(record),
		getSettings: () => ({}),
		getThinkingLevel: () => "off",
		events: {
			emit: (channel: string, data: any) => {
				if (channel === RUNNING_EVENT) broadcasts.push(data);
				for (const h of channels.get(channel) ?? []) h(data);
			},
			on: (channel: string, h: (data: any) => void) => {
				channels.set(channel, [...(channels.get(channel) ?? []), h]);
				return () => {};
			},
		},
	};
	const theme = {
		fg: (_c: string, t: string) => t,
		bold: (t: string) => t,
		bg: (_c: string, t: string) => t,
	};
	const ctx: any = {
		cwd: WORK,
		mode,
		hasUI: mode !== "print",
		model: undefined,
		sessionManager: { getSessionId: () => "sid", getSessionFile: () => undefined },
		ui: {
			theme,
			setStatus: (_k: string, t?: string) => void (status = t),
			setWorkingMessage: (t?: string) => void (working = t),
			setFooter: () => void footers++,
			onTerminalInput: (h: any) => {
				input = h;
				return () => (input = undefined);
			},
			notify: (t: string) => void notes.push(t),
			custom: (factory: any) =>
				new Promise<void>((resolve) => {
					view = factory({ requestRender: () => {} }, theme, getKeybindings(), () => resolve());
				}),
		},
	};
	tasksExtension(pi);
	const emit = async (name: string, event: any = {}) => {
		let result: any;
		for (const h of handlers.get(name) ?? []) result = (await h(event, ctx)) ?? result;
		return result;
	};
	let calls = 0;
	const run = (tool: string, params: any, signal?: AbortSignal) =>
		tools.get(tool).execute(`c${++calls}`, params, signal, undefined, ctx);
	const text = (r: any) => r.content[0].text as string;
	return {
		pi,
		ctx,
		tools,
		sent,
		/** Records passed to `pi.appendUsage`. */
		usage,
		broadcasts,
		emit,
		text,
		bash: (params: any, signal?: AbortSignal) => run("bash", params, signal),
		monitor: (params: any) => run("monitor", params),
		stop: (task_id: string) => run("task_stop", { task_id }),
		settle: (o: any = {}) =>
			emit("agent_before_settle", { outcome: "completed", entries: [], continue: false, ...o }),
		status: () => status,
		working: () => working,
		key: (data: string) => input?.(data),
		tasks: () => commands.get("tasks").handler("", ctx),
		view: () => view,
		/** Footer installs. */
		footers: () => footers,
		/** The rows this extension adds under the footer's status line. */
		rows: (width = 100) => {
			const parts: any[] = [];
			pi.events.emit(FOOTER_EVENT, (part: any) => void parts.push(part));
			return parts.flatMap((part) => part.rows?.(width, theme) ?? []) as string[];
		},
		/** This extension's /config section. */
		configSection: () => {
			const sections: any[] = [];
			pi.events.emit(CONFIG_EVENT, (sec: any) => void sections.push(sec));
			return sections.find((sec) => sec.id === "tasks");
		},
		idOf: (r: any) => text(r).match(/task (\w{6})/)![1],
	};
}

describe("tasks", () => {
	let h: ReturnType<typeof harness>;
	beforeEach(async () => {
		h = harness();
		await h.emit("session_start", {});
	});
	afterEach(() => h.emit("session_shutdown", {}));

	it("declares run_in_background and timeout on pi's bash", () => {
		const bash = h.tools.get("bash");
		assert.ok(bash.parameters.properties.run_in_background);
		assert.equal(bash.parameters.properties.timeout.description, "Timeout in seconds (default 120, at most 600)");
		assert.match(bash.description, /^Execute a bash command[\s\S]*moves to the background[\s\S]*run_in_background/);
		assert.doesNotMatch(bash.description, /Optionally provide a timeout/);
		assert.ok(bash.outputSchema.properties.task_id);
	});

	it("runs foreground commands through pi's bash, leaving nothing behind", async () => {
		const r = await h.bash({ command: "echo hi; echo err >&2" });
		assert.equal(h.text(r), "hi\nerr\n");
		assert.equal(r.structuredContent.exit_code, 0);
		const failed = await h.bash({ command: "exit 3" });
		assert.equal(failed.isError, true);
		assert.match(h.text(failed), /Command exited with code 3/);
		assert.equal(h.status(), undefined);
		assert.equal(h.sent.length, 0);
	});

	it("run_in_background returns at once; the exit report starts a turn", async () => {
		const started = Date.now();
		const r = await h.bash({ command: "echo start; sleep 1; echo done; exit 2", run_in_background: true });
		assert.ok(Date.now() - started < 800);
		const id = h.idOf(r);
		assert.match(h.text(r), new RegExp(`^Running in the background as task ${id}\\. Output: .*${id}\\.log$`));
		assert.equal(r.structuredContent.task_id, id);
		assert.equal(h.status(), "1 shell");
		assert.deepEqual(
			h.broadcasts.at(-1)!.map((t) => [t.id, t.label]),
			[[id, "echo start; sleep 1; echo done; exit 2"]],
		);

		const { message, options } = await waitFor(() => h.sent[0]);
		assert.equal(message.customType, MESSAGE_TYPE);
		assert.match(message.content, new RegExp(`^\\[Background task ${id} exited with code 2 after \\d+s\\]\\n\\$ echo start`));
		assert.match(message.content, /start\ndone\n\nFull output: /);
		assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
		assert.equal(message.details.ok, false);
		assert.equal(readFileSync(message.details.file, "utf8"), "start\ndone\n");
		assert.equal(h.status(), undefined);
		assert.deepEqual(h.broadcasts.at(-1), []);
	});

	it("Ctrl+B moves a running foreground command to the background", async () => {
		assert.equal(h.key("\x02"), undefined); // nothing running: the editor keeps ctrl+b
		const pending = h.bash({ command: "echo before; sleep 2.5; echo after" });
		await waitFor(() => h.working()); // the hint appears after 2s
		assert.match(h.working()!, /ctrl\+b/);
		assert.deepEqual(h.key("\x02"), { consume: true });
		const r = await pending;
		const id = h.idOf(r);
		assert.match(h.text(r), new RegExp(`^before\\n\\n\\[Moved to the background by the user as task ${id}\\. Output: `));
		assert.equal(h.working(), undefined);
		const { message } = await waitFor(() => h.sent[0]);
		assert.match(message.content, /exited with code 0[\s\S]*before\nafter/);
	});

	it("timeouts: a foreground command moves to the background, sleep is stopped, background has no limit", async () => {
		const r = await h.bash({ command: "echo a; sleep 1; echo b", timeout: 0.3 });
		const id = h.idOf(r);
		assert.match(
			h.text(r),
			new RegExp(`^a\\n\\n\\[Command did not complete within its 0\\.3s timeout and was moved to the background as task ${id}\\.`),
		);
		const moved = await waitFor(() => h.sent[0]);
		assert.match(moved.message.content, /exited with code 0[\s\S]*a\nb/);

		await assert.rejects(h.bash({ command: "sleep 5", timeout: 0.2 }), /Command timed out after 0\.2 seconds/);

		await h.bash({ command: "sleep 0.6; echo ok", timeout: 0.2, run_in_background: true });
		const done = await waitFor(() => h.sent[1]);
		assert.match(done.message.content, /exited with code 0[\s\S]*ok/);

		const controller = new AbortController();
		const pending = h.bash({ command: "echo x; sleep 5" }, controller.signal);
		setTimeout(() => controller.abort(), 200);
		await assert.rejects(pending, /Command aborted/);
		await assert.rejects(h.bash({ command: "true", timeout: -1 }), /Invalid timeout/);
	});

	it("timeouts: 2 minutes by default, at most 10; BASH_DEFAULT_TIMEOUT_MS and BASH_MAX_TIMEOUT_MS change them", async () => {
		const saved = { ...process.env };
		try {
			process.env.BASH_DEFAULT_TIMEOUT_MS = "300";
			const r = await h.bash({ command: "echo a; sleep 1" }); // no timeout given
			assert.match(h.text(r), /within its 0\.3s timeout and was moved to the background/);
			process.env.BASH_DEFAULT_TIMEOUT_MS = "200";
			process.env.BASH_MAX_TIMEOUT_MS = "400";
			const capped = await h.bash({ command: "echo b; sleep 1", timeout: 60 });
			assert.match(h.text(capped), /within its 0\.4s timeout/);
		} finally {
			process.env = saved;
		}
		await waitFor(() => h.sent.length === 2);
	});

	it("task_stop kills the whole tree, even under setsid and timeout; bad IDs list running tasks", async () => {
		const file = join(WORK, "tree.pids");
		const command = `timeout 300 sleep 301 & echo $! >> ${file}; setsid sleep 302 & echo $! >> ${file}; sleep 303 & echo $! >> ${file}; wait`;
		const r = await h.bash({ command, run_in_background: true });
		const id = h.idOf(r);
		const tree = await pids(file, 3);
		assert.ok(tree.every(alive));
		await assert.rejects(h.stop("nope"), new RegExp(`No task "nope"\\. Running: ${id} \\(timeout 300`));
		assert.match(h.text(await h.stop(id)), new RegExp(`^Stopped task ${id}\\.`));
		await waitFor(() => tree.every((pid) => !alive(pid)));
		await assert.rejects(h.stop(id), new RegExp(`Task ${id} already was stopped`));
		await sleep(50);
		assert.equal(h.sent.length, 0);
	});

	it("task_stop also finds processes whose parent already exited", async () => {
		const file = join(WORK, "orphan.pids");
		// The subshell exits at once, so the setsid'd sleep is re-parented away from the task.
		const command = `(setsid sh -c 'echo $$ >> ${file}; exec sleep 304' &); sleep 30`;
		const r = await h.bash({ command, run_in_background: true });
		const [orphan] = await pids(file, 1);
		assert.ok(alive(orphan));
		await h.stop(h.idOf(r));
		await waitFor(() => !alive(orphan));
	});

	it("monitor: stdout lines arrive in batches; stderr only in the file; the exit is reported", async () => {
		const r = await h.monitor({
			command: "echo one; echo two; sleep 0.5; echo three; echo oops >&2; sleep 0.3; printf tail",
			description: "test lines",
		});
		const id = h.idOf(r);
		assert.match(h.text(r), new RegExp(`^Monitoring as task ${id} for up to 300s\\. Output: `));
		const end = await waitFor(() => h.sent.find((s) => s.message.details.kind === "end"));
		const events = h.sent.filter((s) => s.message.details.kind === "event").map((s) => s.message.details.lines);
		// The last line arrives with the exit, in one notification.
		assert.deepEqual(events, [["one", "two"], ["three"]]);
		assert.equal(h.sent[0].message.content, `[Monitor ${id}: test lines]\none\ntwo`);
		assert.deepEqual(h.sent[0].options, { deliverAs: "steer", triggerTurn: true });
		assert.match(
			end.message.content,
			new RegExp(`^\\[Monitor ${id}: test lines — exited with code 0 after \\d+s, 3 events\\]\\ntail\\nOutput: `),
		);
		assert.equal(readFileSync(end.message.details.file, "utf8"), "one\ntwo\nthree\noops\ntail");
	});

	it("monitor: stopped at its timeout, and when it sends too many events", { timeout: 20_000 }, async () => {
		await h.monitor({ command: "while true; do sleep 1; done", description: "quiet", timeout: 0.3 });
		const expired = await waitFor(() => h.sent.find((s) => s.message.details.kind === "end"));
		assert.match(expired.message.content, /quiet — reached its 0\.3s timeout after 0s, 0 events/);

		h.sent.length = 0;
		await h.monitor({ command: "while true; do echo tick; sleep 0.25; done", description: "noisy" });
		const stopped = await waitFor(
			() => h.sent.find((s) => s.message.details.kind === "end"),
			15_000,
		);
		assert.match(stopped.message.content, /noisy — was stopped: more than 30 events in a minute/);
		assert.equal(h.sent.filter((s) => s.message.details.kind === "event").length, 30);
	});

	it("counts background commands and monitors on the footer's status line, never in rows", async () => {
		assert.equal(h.footers(), 1);
		await h.bash({ command: "sleep 30", run_in_background: true });
		await h.bash({ command: "sleep 30", run_in_background: true });
		await h.monitor({ command: "sleep 30", description: "watch it" });
		assert.equal(h.status(), "2 shells • 1 monitor");
		assert.deepEqual(h.rows(), []);
		for (const t of h.broadcasts.at(-1)!) await h.stop(t.id);
		assert.equal(h.status(), undefined);
	});

	it("/config says when a trusted project's agent rows setting wins", async () => {
		const project = join(WORK, ".pi");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "settings.json"), JSON.stringify({ tasks: { panel: true } }));
		try {
			await h.emit("session_shutdown", {});
			h = harness();
			h.ctx.isProjectTrusted = () => true;
			await h.emit("session_start", {});
			await h.bash({ command: "sleep 30", run_in_background: true });
			const item = () => h.configSection().items()[0];
			assert.match(item().set("off"), /\/\.pi\/settings\.json sets tasks\.panel for this project, and that wins here\.$/);
			assert.equal(item().value, "on");
			assert.deepEqual(JSON.parse(readFileSync(SETTINGS_FILE, "utf8")), { tasks: { panel: false } });
		} finally {
			rmSync(project, { recursive: true, force: true });
			rmSync(SETTINGS_FILE, { force: true });
		}
	});

	it("/config turns agent rows off and on in settings.json", async () => {
		const file = () => JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
		writeFileSync(SETTINGS_FILE, JSON.stringify({ theme: "dark" }));
		try {
			const item = () => h.configSection().items()[0];
			assert.equal(item().id, "panel");
			assert.equal(item().label, "Agent rows");
			assert.equal(item().value, "on");
			item().set("off");
			assert.deepEqual(file(), { theme: "dark", tasks: { panel: false } });
			assert.equal(item().value, "off");

			// A new session reads it.
			await h.emit("session_shutdown", {});
			h = harness();
			await h.emit("session_start", {});
			assert.equal(item().value, "off");

			item().set("on"); // the default: the key goes away
			assert.deepEqual(file(), { theme: "dark" });
			assert.equal(item().value, "on");
		} finally {
			rmSync(SETTINGS_FILE, { force: true });
		}
	});

	it("/tasks lists tasks, running first and newest first; x stops the selected one", async () => {
		const r = await h.bash({ command: "echo serving; sleep 30", run_in_background: true });
		await sleep(10);
		await h.monitor({ command: "sleep 30", description: "watch it" });
		const closed = h.tasks();
		const render = () => h.view().render(100) as string[];
		let lines = render();
		assert.equal(lines[0], " Background tasks  2 running · 0 done");
		assert.match(lines[2], /^ › ○ watch it\s+monitor · \d+s$/);
		assert.match(lines[3], /^ {3}○ echo serving; sleep 30\s+bash · \d+s$/);
		assert.ok(!lines.join("\n").includes(h.idOf(r))); // IDs are for the model
		assert.equal(lines.at(-1), " ↑↓ select · enter view · x stop · esc close");
		h.view().handleInput("\x1b[B");
		h.view().handleInput("x");
		const { message, options } = await waitFor(() => h.sent[0]);
		assert.match(message.content, /was stopped by the user/);
		assert.deepEqual(options, { triggerTurn: false });
		lines = render();
		assert.equal(lines[0], " Background tasks  1 running · 1 done");
		assert.match(lines[3], /^ › ■ echo serving; sleep 30\s+bash · \d+s$/); // the cursor stays on it
		assert.equal(lines.at(-2), "   was stopped by the user · serving"); // how it ended, and its last line
		assert.equal(lines.at(-1), " ↑↓ select · enter view · esc close");
		h.view().handleInput("\x1b");
		await closed;
	});

	it("/tasks: enter shows a task's output, which follows until scrolled up; esc goes back", async () => {
		await h.bash({ command: "seq 1 200; sleep 30", run_in_background: true });
		const closed = h.tasks();
		const render = () => h.view().render(100).join("\n");
		h.view().handleInput("\r");
		await waitFor(() => /^ {3}200$/m.test(render()));
		assert.match(h.view().render(100)[0], /^ seq 1 200; sleep 30\s+bash · running · \d+s$/);
		assert.match(render(), /\.log · following\n ↑↓ scroll · x stop · esc back$/);
		h.view().handleInput("\x1b[A"); // up a line
		assert.match(render(), /\.log · lines \d+–199 of 200\n ↑↓ scroll · end follow · x stop · esc back$/);
		h.view().handleInput("\x1b[5~"); // page up
		assert.doesNotMatch(render(), /^ {3}(199|200)$/m);
		h.view().handleInput("\x1b[F"); // end: follow again
		assert.match(render(), /^ {3}200$/m);
		h.view().handleInput("x");
		await waitFor(() => /\.log · was stopped by the user\n/.test(render()));
		assert.match(h.view().render(100)[0], /bash · stopped · \d+s$/);
		h.view().handleInput("\x1b"); // back to the list
		assert.match(render(), /^ Background tasks {2}0 running · 1 done/);
		h.view().handleInput("\x1b");
		await closed;
	});

	it("shutdown kills running tasks and foreground commands without reporting", async () => {
		const file = join(WORK, "shell.pids");
		await h.bash({ command: `echo $$ >> ${file}; sleep 30`, run_in_background: true });
		const fg = h.bash({ command: `echo $$ >> ${file}; sleep 31` }).catch((err: Error) => err);
		const [pid, fgPid] = await pids(file, 2);
		await h.emit("session_shutdown", {});
		await waitFor(() => !alive(pid) && !alive(fgPid));
		assert.ok(await fg); // pi's bash reports the killed foreground command
		await sleep(50);
		assert.equal(h.sent.length, 0);
		assert.deepEqual(h.broadcasts.at(-1), []);
	});

	it("a task killed by a session switch never reports into the next session", async () => {
		await h.bash({ command: "sleep 30", run_in_background: true });
		await h.emit("session_shutdown", {});
		await h.emit("session_start", {}); // same instance, next session
		await sleep(200);
		assert.equal(h.sent.length, 0);
		assert.equal(h.status(), undefined);
	});

	it("headless runs wait at the final settle, continue with each notice, and limit tasks", async () => {
		h = harness("print");
		await h.emit("session_start", {});
		// A monitor's last line arrives with its exit.
		await h.monitor({ command: "sleep 0.2; echo built", description: "build" });
		const ended = await h.settle();
		assert.match(ended.entries[0].content, /^\[Monitor \w{6}: build — exited with code 0 after \d+s, 1 event\]\nbuilt\nOutput: /);

		const r = await h.bash({ command: "sleep 0.2; echo ok", run_in_background: true });
		assert.equal(await h.settle({ continue: true }), undefined); // another extension continues
		const result = await h.settle();
		assert.equal(result.continue, true);
		assert.equal(result.entries[0].customType, MESSAGE_TYPE);
		assert.match(result.entries[0].content, new RegExp(`task ${h.idOf(r)} exited with code 0[\\s\\S]*ok`));
		assert.equal(await h.settle(), undefined); // nothing left to wait for

		await h.monitor({ command: "sleep 0.2; echo ready; sleep 30", description: "server" });
		const event = await h.settle();
		assert.match(event.entries[0].content, /^\[Monitor \w{6}: server\]\nready$/);

		await h.bash({ command: "sleep 30", timeout: 0.3, run_in_background: true });
		await h.stop(h.broadcasts.at(-1)!.find((t) => t.label.startsWith("monitor"))!.id);
		const limited = await h.settle();
		assert.match(limited.entries[0].content, /was stopped after reaching its background time limit \(0s\)/);
		assert.equal(h.sent.length, 0);
	});
});

describe("agent", () => {
	let h: ReturnType<typeof harness>;
	let stub: Stub;
	const saved = { ...process.env };
	before(async () => {
		stub = await startStub(async (messages, body) => {
			const last = messages.at(-1);
			if (last?.role === "tool") return { text: `after tool: ${JSON.stringify(last.content).slice(0, 60)}` };
			const prompt = lastText(messages);
			const users = messages.filter((m: any) => m.role === "user").length;
			const spawn = prompt.match(/SPAWN:(\S+)/);
			if (spawn)
				return {
					tool: "bash",
					args: { command: `sleep 305 & echo $! > ${spawn[1]}; wait`, run_in_background: true },
				};
			if (prompt.includes("SLOW")) await sleep(1500);
			const tools = (body.tools ?? []).map((t: any) => t.function.name).join(",");
			return { text: `report ${users} [${tools}]: ${prompt}` };
		});
		Object.assign(process.env, stub.env);
		mkdirSync(join(stub.agentDir, "agents"));
		writeFileSync(
			join(stub.agentDir, "agents", "scout.md"),
			"---\nname: scout\ndescription: Finds things fast\ntools: read\n---\nYou are SCOUT-PROMPT.\n",
		);
	});
	after(async () => {
		process.env = saved;
		await stub.close();
	});
	beforeEach(async () => {
		h = harness();
		h.ctx.model = { provider: "stub", id: "echo" };
		h.ctx.isProjectTrusted = () => false;
		await h.emit("session_start", {});
	});
	afterEach(() => h.emit("session_shutdown", {}));
	const agent = (params: any, signal?: AbortSignal, onUpdate?: (r: any) => void) =>
		h.tools.get("agent").execute("a1", params, signal, onUpdate, h.ctx);

	it("lists named agents; runs one in the foreground, with its usage, and resumes it", async () => {
		assert.match(h.tools.get("agent").description, /Named agents \(agent\): scout — Finds things fast/);
		const updates: any[] = [];
		const r = await agent({ description: "say hi", prompt: "hello there" }, undefined, (u) => updates.push(u));
		assert.match(h.text(r), /^report 1 \[read,bash,edit,write,monitor,task_stop\]: hello there\n\n\[Agent (\w{6}) completed after \d+s, 1 turn, ↑100 ↓10 tokens\. Transcript: /);
		assert.equal(r.isError, false);
		// Its usage is in the session's totals, by the model that served it; not also on the result.
		assert.equal(r.usage, undefined);
		assert.deepEqual(
			h.usage.map((u) => [u.kind, u.provider, u.model, u.note, u.usage.input, u.usage.output]),
			[["subagent", "stub", "echo", "general-purpose", 100, 10]],
		);
		assert.equal(r.details.turns, 1);
		const id = r.details.id;
		assert.match(readFileSync(r.details.file, "utf8"), /^hello there\n\n\nreport 1/);
		assert.equal(h.sent.length, 0); // its result was the report
		assert.match(h.rows()[0], /^✓ general-purpose  say hi\s+\d+s · ↓ 110 tokens$/); // for 30 s
		const closed = h.tasks(); // listed as ended, with its transcript
		assert.match(h.view().render(120)[2], /^ › ✓ say hi\s+general-purpose · \d+s$/);
		assert.match(h.view().render(120).at(-2), /^ {3}completed · report 1 \[/); // the selected task's outcome and last words
		h.view().handleInput("\r");
		const out = h.view().render(120).join("\n");
		assert.match(out, /^ say hi\s+general-purpose · done · \d+s · ↓ 110 tokens\n\n {3}hello there\n/);
		assert.match(out, /\n {3}report 1 /);
		h.view().handleInput("\x1b");
		h.view().handleInput("\x1b");
		await closed;

		const pending = agent({ description: "follow up", prompt: "SLOW, and again", resume: id });
		await sleep(100);
		const listing = h.tasks();
		const rows = h.view().render(120).filter((l: string) => /say hi|follow up/.test(l));
		assert.equal(rows.length, 1); // the resumed run replaces the last one
		assert.match(rows[0], /^ › ○ follow up\s+general-purpose · \d+s$/);
		h.view().handleInput("\x1b");
		await listing;
		const again = await pending;
		assert.equal(again.details.id, id);
		assert.match(h.text(again), /^report 2 \[.*\]: SLOW, and again/); // it kept its context
		assert.match(readFileSync(again.details.file, "utf8"), /hello there[\s\S]*── resumed ──\nSLOW, and again/);

		const filled = await agent({ description: "filled in", prompt: "again", agent: "default", model: "none", resume: "null", run_in_background: null });
		assert.notEqual(filled.details.id, id); // a new general agent on the session model
		assert.equal(filled.details.model, "stub/echo");
		assert.match(h.text(filled), /^report 1 \[/);

		await assert.rejects(agent({ description: "x", prompt: "x", resume: "nope" }), new RegExp(`No agent "nope"\\. Agents this session: ${id}`));
		await assert.rejects(agent({ description: "x", prompt: "x", agent: "ghost" }), /No agent named "ghost"\. Available: scout/);
	});

	it("named agents get their tools and prompt", async () => {
		const r = await agent({ description: "scout it", prompt: "look", agent: "scout" });
		assert.match(h.text(r), /^report 1 \[read\]: look/);
		const system = stub.requests.at(-1).messages[0];
		assert.match(JSON.stringify(system), /SCOUT-PROMPT/);
	});

	it("runs in the background and reports; a failed start reports why", async () => {
		const r = await agent({ description: "bg work", prompt: "SLOW job", run_in_background: true });
		const id = r.details.id;
		assert.match(h.text(r), new RegExp(`^Agent ${id} is running in the background`));
		assert.equal(h.status(), undefined); // it has a row
		assert.equal(h.broadcasts.at(-1)![0].label, "agent: bg work");
		const { message, options } = await waitFor(() => h.sent[0], 15_000);
		assert.match(message.content, new RegExp(`^\\[Agent ${id}: bg work — completed after \\d+s, 1 turn, ↑100 ↓10 tokens\\]\\nreport 1 \\[.*\\]: SLOW job\\n\\nTranscript: `));
		assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });

		const failed = await agent({ description: "bad model", prompt: "x", model: "nope/missing" });
		assert.equal(failed.isError, true);
		assert.match(failed.details.outcome, /^failed \(exit code 1\): Error: Model "nope\/missing" not found/);
		assert.doesNotMatch(failed.details.outcome, /No project session found/);
	});

	it("lists agents under the footer's status line, briefly after they end; off counts them there", async () => {
		try {
			assert.deepEqual(h.rows(), []);
			const pending = agent({ description: "look around", prompt: "SLOW", agent: "scout" });
			await agent({ description: "bg work", prompt: "SLOW job", run_in_background: true });
			let rows = h.rows();
			assert.match(rows[0], /^○ scout  look around\s+\d+s · ↓ 0 tokens$/);
			assert.match(rows[1], /^○ general-purpose  bg work\s+\d+s · ↓ 0 tokens$/);
			assert.ok(rows.every((l) => visibleWidth(l) === 100));
			assert.ok(h.rows(30).every((l) => visibleWidth(l) <= 30));
			assert.equal(h.status(), undefined);
			const closed = h.tasks(); // the foreground agent too
			const list = h.view().render(100).join("\n");
			assert.match(list, /○ bg work\s+general-purpose · \d+s/);
			assert.match(list, /○ look around\s+scout · \d+s/);
			h.view().handleInput("\x1b");
			await closed;

			const item = () => h.configSection().items()[0];
			item().set("off");
			assert.deepEqual(h.rows(), []);
			assert.equal(h.status(), "1 agent"); // the background one; the other shows in its tool call
			item().set("on");
			assert.equal(h.status(), undefined);

			await pending;
			await waitFor(() => h.sent[0], 15_000);
			rows = h.rows();
			assert.match(rows[0], /^✓ scout  look around\s+\d+s · ↓ 110 tokens$/);
			assert.match(rows[1], /^✓ general-purpose  bg work/);
			const now = Date.now;
			try {
				Date.now = () => now() + 31_000;
				assert.deepEqual(h.rows(), []);
			} finally {
				Date.now = now;
			}
		} finally {
			rmSync(SETTINGS_FILE, { force: true });
		}
	});

	it("an agent running at shutdown counts what it used so far, once", async () => {
		const file = join(WORK, "shutdown-child.pid");
		await agent({ description: "waiter", prompt: `SPAWN:${file}`, run_in_background: true });
		const [pid] = await pids(file, 1);
		// Two turns (the call, then its reply); then it waits on its own background task.
		await waitFor(() => h.rows().some((l) => l.includes("↓ 220 tokens")), 15_000);
		await h.emit("session_shutdown", {});
		await waitFor(() => !alive(pid));
		await sleep(100); // its exit lands after the shutdown
		assert.deepEqual(
			h.usage.map((u) => [u.kind, u.usage.input, u.usage.output]),
			[["subagent", 200, 20]],
		);
	});

	it("Ctrl+B moves a running agent to the background", async () => {
		const pending = agent({ description: "slow one", prompt: "SLOW" });
		await sleep(300);
		assert.deepEqual(h.key("\x02"), { consume: true });
		const r = await pending;
		assert.match(h.text(r), /^\[Moved to the background by the user as agent \w{6}\./);
		const { message } = await waitFor(() => h.sent[0], 15_000);
		assert.match(message.content, /— completed after/);
	});

	it("stopping an agent also stops what its own tasks started", async () => {
		const file = join(WORK, "agent-child.pid");
		const r = await agent({ description: "spawner", prompt: `SPAWN:${file}`, run_in_background: true });
		const [pid] = await pids(file, 1);
		assert.ok(alive(pid));
		const row = h.rows().find((l) => l.includes("spawner"));
		assert.match(row!, /^○ general-purpose  spawner · bash sleep 305 & echo [\s\S]*\s\d+s · ↓ \d+ tokens$/); // what it is doing
		await h.stop(r.details.id);
		assert.equal(h.usage.length, 1); // a stopped agent's usage counts too
		const closed = h.tasks();
		h.view().handleInput("\r");
		assert.match(h.view().render(120).join("\n"), /^ spawner\s+general-purpose · stopped[\s\S]*→ bash sleep 305[\s\S]*\.log · was stopped\n/);
		h.view().handleInput("\x1b");
		h.view().handleInput("\x1b");
		await closed;
		await waitFor(() => !alive(pid));
	});
});

describe("agent usage", () => {
	let h: ReturnType<typeof harness>;
	let stub: Stub;
	const saved = { ...process.env };
	before(async () => {
		stub = await startStub(async (messages) => {
			if (/summar/i.test(JSON.stringify(messages[0]?.content ?? "").slice(0, 300))) return { text: "## Goal\nSummary." };
			if (messages.at(-1)?.role === "tool") return { text: "metered it" };
			return { tool: "metered", args: {} };
		});
		Object.assign(process.env, stub.env);
		// In the child: a tool that reports usage on its result and records some, and a command that compacts.
		const probe = join(stub.agentDir, "probe.ts");
		writeFileSync(
			probe,
			`const u = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
export default function (pi) {
	pi.registerTool({
		name: "metered",
		label: "metered",
		description: "Reports usage",
		parameters: { type: "object", properties: {} },
		async execute() {
			pi.appendUsage({ kind: "probe", provider: "stub", model: "judge", usage: u(7, 3) });
			return { content: [{ type: "text", text: "ok" }], details: {}, usage: u(20, 2) };
		},
	});
	pi.registerCommand("probe-compact", {
		handler: (_args, ctx) => new Promise((resolve, reject) => ctx.compact({ onComplete: resolve, onError: reject })),
	});
}
`,
		);
		const settings = join(stub.agentDir, "settings.json");
		writeFileSync(
			settings,
			JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), extensions: [probe], compaction: { keepRecentTokens: 1 } }),
		);
	});
	after(async () => {
		process.env = saved;
		await stub.close();
	});
	beforeEach(async () => {
		h = harness();
		h.ctx.model = { provider: "stub", id: "echo" };
		h.ctx.isProjectTrusted = () => false;
		await h.emit("session_start", {});
	});
	afterEach(() => h.emit("session_shutdown", {}));
	const agent = (params: any) => h.tools.get("agent").execute("a1", params, undefined, undefined, h.ctx);

	it("counts its tool results', extensions' and compactions' usage, as its /session does", async () => {
		const r = await agent({ description: "meter", prompt: "METER" });
		assert.match(h.text(r), /^metered it\n\n\[Agent \w{6} completed after \d+s, 2 turns, ↑227 ↓25 tokens\./);
		await agent({ description: "compact", prompt: "/probe-compact", resume: r.details.id });
		assert.deepEqual(
			h.usage.map((u) => [u.kind, u.provider, u.model, u.usage.input, u.usage.output]),
			[
				["subagent", "stub", "echo", 200, 20],
				["subagent", "stub", "judge", 7, 3],
				["subagent", "Tools", "summaries", 20, 2],
				["subagent", "Tools", "summaries", 100, 10],
			],
		);
	});
});
