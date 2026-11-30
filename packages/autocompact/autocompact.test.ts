import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { promisify } from "node:util";
import { after, before, beforeEach, describe, it } from "node:test";
import { type Stub, startStub } from "../../test/stub.ts";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "autocompact-test-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const SETTINGS_FILE = join(AGENT_DIR, "settings.json");
process.on("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

const { CONFIG_EVENT } = await import("@hitori-chan/pi-settings");
const { applyModel, baseTokens, formatTokens, minThreshold, parseCommand, parseTokens, plan, presets, resolve, USAGE } =
	await import("./core.ts");
const { default: autocompact } = await import("./index.ts");

const file = () => JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));

describe("core", () => {
	it("parses token counts", () => {
		assert.equal(parseTokens("200k"), 200_000);
		assert.equal(parseTokens("1.5M"), 1_500_000);
		assert.equal(parseTokens("150_000"), 150_000);
		assert.equal(parseTokens("150,000 tokens"), 150_000);
		assert.equal(parseTokens(" 64K "), 64_000);
		assert.equal(parseTokens("lots"), undefined);
		assert.equal(parseTokens(""), undefined);
	});

	it("parses commands against the window", () => {
		const cmd = (args: string, window = 200_000) => parseCommand(args, window);
		assert.deepEqual(cmd(""), { kind: "status" });
		assert.deepEqual(cmd("status"), { kind: "status" });
		for (const a of ["auto", "default", "reset"]) assert.deepEqual(cmd(a), { kind: "auto" });
		assert.deepEqual(cmd("off"), { kind: "enable", enabled: false });
		assert.deepEqual(cmd("ON"), { kind: "enable", enabled: true });
		assert.deepEqual(cmd("100k"), { kind: "set", tokens: 100_000 });
		assert.deepEqual(cmd("60%"), { kind: "set", tokens: 120_000 });
		const error = (args: string, window?: number) => {
			const c = cmd(args, window);
			return c.kind === "error" ? c.message : `not an error: ${JSON.stringify(c)}`;
		};
		assert.match(error("150%"), /between 1% and 100%/);
		assert.match(error("50%", 0), /context window is unknown/);
		assert.match(error("200k", 0), /context window is unknown/); // pi has no threshold to move
		assert.match(error("300k"), /^300k is more than this model's 200k context window/);
		assert.equal(error("0"), USAGE);
		assert.equal(error("soon"), USAGE);
	});

	it("measures the base every request carries", () => {
		assert.equal(baseTokens("x".repeat(398), [{ name: "a" }]), 103); // (398 + 14) / 4
		assert.equal(minThreshold(5_000), 22_000); // 2 × (5k base + 4k summary + 2k kept)
		assert.equal(minThreshold(12_000), 36_000);
	});

	it("plans a threshold that leaves half of itself free after each compaction", () => {
		// 100k with a 5k base: 50k − 5k − 4k = 41k of room, so pi's 20k fits.
		assert.deepEqual(plan(100_000, 200_000, 5_000, 20_000), { reserve: 100_000, keepRecent: undefined, kept: 20_000, after: 29_000 });
		// 40k: 11k of room, so this model keeps 11k.
		assert.deepEqual(plan(40_000, 200_000, 5_000, 20_000), { reserve: 160_000, keepRecent: 11_000, kept: 11_000, after: 20_000 });
		// A larger setting for the model stays when it fits, and is lowered when it does not.
		assert.deepEqual(plan(200_000, 1_000_000, 5_000, 20_000, 40_000), { reserve: 800_000, keepRecent: 40_000, kept: 40_000, after: 49_000 });
		assert.deepEqual(plan(40_000, 200_000, 5_000, 20_000, 30_000), { reserve: 160_000, keepRecent: 11_000, kept: 11_000, after: 20_000 });
		// A value lowered for an earlier, smaller threshold goes back to pi's.
		assert.deepEqual(plan(100_000, 200_000, 5_000, 20_000, 3_000), { reserve: 100_000, keepRecent: undefined, kept: 20_000, after: 29_000 });
		// Too low to make room at all.
		const tooLow = plan(20_000, 200_000, 5_000, 20_000);
		assert.ok("error" in tooLow);
		assert.match(tooLow.error, /^At 20k, compaction could not make room: every request carries about 5\.0k of system prompt and tool definitions.*The smallest threshold for this model is 22k\.$/);
		assert.ok(!("error" in plan(22_000, 200_000, 5_000, 20_000)));
	});

	it("resolves settings like pi: model override, then compaction, then defaults", () => {
		assert.deepEqual(resolve(undefined, "a/b"), { enabled: true, reserve: 16_384, keepRecent: 20_000, keep: 20_000, modelKeep: undefined, perModel: false });
		const c = { enabled: false, reserveTokens: 30_000, keepRecentTokens: 10_000, modelOverrides: { "a/b": { reserveTokens: 100_000, keepRecentTokens: 4_000 } } };
		assert.deepEqual(resolve(c, "a/b"), { enabled: false, reserve: 100_000, keepRecent: 4_000, keep: 10_000, modelKeep: 4_000, perModel: true });
		assert.deepEqual(resolve(c, "a/c"), { enabled: false, reserve: 30_000, keepRecent: 10_000, keep: 10_000, modelKeep: undefined, perModel: false });
		assert.equal(resolve({ reserveTokens: -1, modelOverrides: { "a/b": { reserveTokens: "1k" } } }, "a/b").reserve, 16_384);
	});

	it("sets and removes one model's values, keeping everything else", () => {
		const s: Record<string, any> = { theme: "dark" };
		applyModel(s, "a/b", { reserveTokens: 100_000, keepRecentTokens: 8_000 });
		assert.deepEqual(s, { theme: "dark", compaction: { modelOverrides: { "a/b": { reserveTokens: 100_000, keepRecentTokens: 8_000 } } } });
		applyModel(s, "a/b", { reserveTokens: 120_000, keepRecentTokens: undefined });
		assert.deepEqual(s, { theme: "dark", compaction: { modelOverrides: { "a/b": { reserveTokens: 120_000 } } } });
		applyModel(s, "a/b", { reserveTokens: undefined, keepRecentTokens: undefined });
		assert.deepEqual(s, { theme: "dark" });
		const kept: Record<string, any> = { compaction: { enabled: true, modelOverrides: { "a/b": { reserveTokens: 1, other: 5 }, "x/y": { reserveTokens: 2 } } } };
		applyModel(kept, "a/b", { reserveTokens: undefined, keepRecentTokens: undefined });
		assert.deepEqual(kept, { compaction: { enabled: true, modelOverrides: { "a/b": { other: 5 }, "x/y": { reserveTokens: 2 } } } });
	});

	it("formats tokens like pi's footer and offers presets from the minimum to below the window", () => {
		assert.deepEqual([950, 1_200, 45_000, 1_000_000, 1_300_000].map(formatTokens), ["950", "1.2k", "45k", "1M", "1.3M"]);
		assert.deepEqual(presets(200_000), ["auto", "64k", "100k", "150k"]); // 50% and 75% are 100k and 150k
		assert.deepEqual(presets(262_144), ["auto", "64k", "100k", "131k", "150k", "197k", "200k"]);
		assert.deepEqual(presets(200_000, 80_000), ["auto", "100k", "150k"]);
		assert.deepEqual(presets(0), ["auto"]);
	});
});

type Handler = (event: any, ctx: any) => any;

/** The base every request carries in these tests: 5k tokens of system prompt, no tools. */
const SYSTEM_PROMPT = "x".repeat(19_998);

function harness(opts: { mode?: string; tokens?: number } = {}) {
	const handlers = new Map<string, Handler[]>();
	const channels = new Map<string, ((data: any) => void)[]>();
	const commands = new Map<string, any>();
	const notes: { text: string; level: string }[] = [];
	const statuses = new Map<string, string | undefined>();
	/** pi's own copy of the settings: loaded at start and on reload. */
	const load = () => {
		try {
			return file();
		} catch {
			return {};
		}
	};
	let live = load();
	let reloads = 0;
	let idle = true;
	const usage = { tokens: opts.tokens ?? 40_000 as number | null };
	const mode = opts.mode ?? "tui";
	const pi: any = {
		on: (name: string, h: Handler) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerCommand: (name: string, c: any) => void commands.set(name, c),
		getSettings: () => structuredClone(live),
		getActiveTools: () => [],
		getAllTools: () => [],
		events: {
			emit: (channel: string, data: any) => {
				for (const h of channels.get(channel) ?? []) h(data);
			},
			on: (channel: string, h: (data: any) => void) => void channels.set(channel, [...(channels.get(channel) ?? []), h]),
		},
	};
	const ctx: any = {
		cwd: AGENT_DIR,
		mode,
		hasUI: mode === "tui",
		model: { provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 200_000 },
		isIdle: () => idle,
		reload: async () => {
			reloads++;
			live = load();
		},
		getContextUsage: () => ({ tokens: usage.tokens }),
		getSystemPrompt: () => SYSTEM_PROMPT,
		ui: {
			theme: { fg: (_c: string, t: string) => t },
			notify: (text: string, level: string) => void notes.push({ text, level }),
			setStatus: (key: string, text?: string) => void statuses.set(key, text),
		},
	};
	autocompact(pi);
	const emit = async (name: string, event: any = {}) => {
		for (const h of handlers.get(name) ?? []) await h(event, ctx);
	};
	return {
		pi,
		ctx,
		emit,
		usage,
		run: (args: string) => commands.get("autocompact").handler(args, ctx),
		complete: (prefix: string) => commands.get("autocompact").getArgumentCompletions(prefix),
		notes,
		last: () => notes.at(-1)?.text ?? "",
		status: () => statuses.get("autocompact"),
		reloads: () => reloads,
		busy: () => void (idle = false),
		section: () => {
			const sections: any[] = [];
			pi.events.emit(CONFIG_EVENT, (s: any) => void sections.push(s));
			return sections.find((s) => s.id === "autocompact");
		},
	};
}

describe("/autocompact", () => {
	const KEY = "anthropic/claude-sonnet-5-5";
	const model = () => file().compaction.modelOverrides[KEY];
	beforeEach(() => writeFileSync(SETTINGS_FILE, `${JSON.stringify({ theme: "dark" })}\n`));

	it("shows pi's default for the model", async () => {
		const h = harness();
		await h.emit("session_start");
		assert.equal(h.status(), undefined); // pi's footer already shows the default
		await h.run("");
		assert.match(
			h.last(),
			new RegExp(`^Auto-compact for ${KEY}: at 184k \\(92% of 200k\\), pi's default, keeping the last 20k\\nContext: 40k, 144k before compaction\\nUsage:`),
		);
	});

	it("saves a threshold as the model's reserve and reloads when idle", async () => {
		const h = harness();
		await h.emit("session_start");
		await h.run("100k");
		assert.deepEqual(file(), { theme: "dark", compaction: { modelOverrides: { [KEY]: { reserveTokens: 100_000 } } } });
		assert.equal(h.reloads(), 1);
		assert.equal(h.last(), `Auto-compact at 100k for ${KEY}. Reloading to apply it.`);
		await h.emit("session_start"); // after the reload
		assert.equal(h.status(), "auto-compact 40k/100k");
		await h.run("status");
		assert.match(
			h.last(),
			new RegExp(
				`^Auto-compact for ${KEY}: at 100k \\(50% of 200k\\), keeping the last 20k\\nEach compaction leaves about 29k: 5\\.0k of system prompt and tools, the summary, and the last 20k of the conversation\\.\\nContext: 40k, 60k before compaction`,
			),
		);

		await h.run("auto");
		assert.deepEqual(file(), { theme: "dark" });
		assert.equal(h.reloads(), 2);
		await h.run("off");
		assert.deepEqual(file(), { theme: "dark", compaction: { enabled: false } });
		await h.run("off"); // nothing changes: no reload
		assert.equal(h.reloads(), 3);
		assert.equal(h.last(), "Auto-compact off.");
	});

	it("keeps less recent conversation for a low threshold, and restores pi's for a higher one", async () => {
		const h = harness();
		await h.emit("session_start");
		await h.run("40k");
		assert.deepEqual(model(), { reserveTokens: 160_000, keepRecentTokens: 11_000 });
		assert.match(h.last(), /^Auto-compact at 40k for anthropic\/claude-sonnet-5-5, keeping the last 11k of the conversation \(less than compaction\.keepRecentTokens, so each compaction frees at least half\)\. Reloading to apply it\.$/);
		await h.run("150k");
		assert.deepEqual(model(), { reserveTokens: 50_000 }); // pi's 20k fits again
		await h.run("40k");
		await h.run("auto"); // pi's defaults for the model: both values go
		assert.deepEqual(file(), { theme: "dark" });
	});

	it("refuses a threshold compaction cannot get under", async () => {
		const h = harness();
		await h.run("20k");
		assert.equal(h.notes.at(-1)!.level, "warning");
		assert.match(h.last(), /^At 20k, compaction could not make room: .* The smallest threshold for this model is 22k\.$/);
		assert.deepEqual(file(), { theme: "dark" });
		h.ctx.model = undefined;
		await h.run("100k");
		assert.equal(h.last(), "No model selected.");
	});

	it("warns once when a compaction leaves the context near the threshold", async () => {
		writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { modelOverrides: { [KEY]: { reserveTokens: 160_000 } } } }));
		const h = harness({ tokens: 20_000 });
		await h.emit("session_start");
		await h.emit("turn_end"); // no compaction yet: nothing to check
		assert.equal(h.notes.length, 0);
		await h.emit("session_compact");
		h.usage.tokens = null; // unknown right after compaction
		await h.emit("turn_end");
		assert.equal(h.notes.length, 0);
		h.usage.tokens = 33_000; // the first reading: 33k of 40k
		await h.emit("turn_end");
		assert.equal(h.notes.length, 1);
		assert.equal(h.notes[0].level, "warning");
		assert.match(h.last(), /^Compaction left 33k of the 40k threshold for anthropic\/claude-sonnet-5-5, so it will run again soon\. Raise it to at least 66k: \/autocompact 66k\.$/);
		await h.emit("session_compact");
		await h.emit("turn_end");
		assert.equal(h.notes.length, 1); // once per model

		const fine = harness({ tokens: 12_000 });
		await fine.emit("session_start");
		await fine.emit("session_compact");
		await fine.emit("turn_end");
		assert.equal(fine.notes.length, 0); // 12k of 40k: room made

		// What compaction keeps can outgrow half the window: no threshold helps.
		writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { modelOverrides: { [KEY]: { reserveTokens: 20_000 } } } }));
		const big = harness({ tokens: 150_000 });
		await big.emit("session_start");
		await big.emit("session_compact");
		await big.emit("turn_end");
		assert.match(big.last(), /^Compaction left 150k of the 180k threshold .*, so it will run again soon\. What each compaction keeps takes over half of this model's context window\.$/);
	});

	it("warns near the threshold in the footer", async () => {
		writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { modelOverrides: { [KEY]: { reserveTokens: 150_000 } } } }));
		const h = harness({ tokens: 46_000 });
		const colors: string[] = [];
		h.ctx.ui.theme.fg = (c: string, t: string) => (colors.push(c), t);
		await h.emit("session_start");
		assert.equal(h.status(), "auto-compact 46k/50k");
		assert.deepEqual(colors, ["warning"]);
	});

	it("says in the status when compaction would leave too little room", async () => {
		// 30k set without planning what to keep: pi's 20k plus the base nearly fills it.
		writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { modelOverrides: { [KEY]: { reserveTokens: 170_000 } } } }));
		const h = harness();
		await h.emit("session_start");
		await h.run("");
		assert.match(
			h.last(),
			/\nEach compaction leaves about 29k of 30k \(5\.0k of system prompt and tools, the summary, and the last 20k of the conversation\), so it runs again soon\. \/autocompact 30k keeps the last 6\.0k instead\.\n/,
		);
		// A base that grew past what any kept slice allows.
		h.ctx.getSystemPrompt = () => "x".repeat(60_000);
		await h.run("");
		assert.match(h.last(), /\nThis threshold is too low now\. At 30k, compaction could not make room: .* The smallest threshold for this model is 43k\.\n/); // a 15k base: 60,002 chars / 4
	});

	it("waits for /reload while a run or background task would be interrupted", async () => {
		const h = harness();
		h.busy();
		await h.run("150k");
		assert.equal(h.reloads(), 0);
		assert.match(h.last(), /^Auto-compact at 150k for .*\. Saved to settings\.json; pi uses it after a reload: run \/reload once this run ends\.$/);
		await h.run("");
		assert.match(h.last(), /: at 184k \(92% of 200k\), pi's default, keeping the last 20k\n[\s\S]*settings\.json says at 150k \(75% of 200k\), keeping the last 20k; pi uses it after \/reload\./);

		const t = harness();
		t.pi.events.emit("tasks:running", [{ id: "a" }, { id: "b" }]);
		await t.run("auto");
		assert.equal(t.reloads(), 0);
		assert.match(t.last(), /run \/reload when convenient; it stops the 2 running background tasks\.$/);
	});

	it("refuses a threshold when the model's window is unknown", async () => {
		const h = harness();
		h.ctx.model = { provider: "local", id: "custom", contextWindow: 0 };
		await h.emit("session_start");
		await h.run("200k");
		assert.match(h.last(), /context window is unknown/);
		assert.deepEqual(file(), { theme: "dark" }); // no negative reserve for pi to reject
		assert.deepEqual(
			h.section().items().map((i: any) => i.id),
			["enabled"],
		);
		await h.run("off"); // the switch still works
		assert.deepEqual(file(), { theme: "dark", compaction: { enabled: false } });
	});

	it("says when a trusted project's settings win", async () => {
		const project = join(AGENT_DIR, ".pi");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "settings.json"), JSON.stringify({ compaction: { modelOverrides: { [KEY]: { reserveTokens: 50_000 } } } }));
		try {
			const h = harness();
			h.ctx.isProjectTrusted = () => true;
			await h.emit("session_start");
			await h.run("100k");
			assert.equal(h.notes.at(-1)!.level, "warning");
			assert.match(
				h.last(),
				/^Saved to settings\.json, but .*\/\.pi\/settings\.json sets compaction\.modelOverrides\["anthropic\/claude-sonnet-5-5"\]\.reserveTokens for this project, and that wins here\.$/,
			);
			assert.equal(model().reserveTokens, 100_000);
			assert.equal(h.reloads(), 0); // nothing pi uses changed
			await h.run("");
			assert.match(h.last(), /\.pi\/settings\.json sets compaction values for this project/);
			assert.equal(h.section().items()[0].set("off"), undefined); // the project leaves the switch alone
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});

	it("saves without reloading in print mode, and says so on stderr", async () => {
		const h = harness({ mode: "print" });
		const out: string[] = [];
		const write = process.stderr.write;
		process.stderr.write = ((chunk: string) => (out.push(chunk), true)) as typeof write;
		try {
			await h.run("120k");
		} finally {
			process.stderr.write = write;
		}
		assert.equal(h.reloads(), 0);
		assert.equal(model().reserveTokens, 80_000);
		assert.deepEqual(out, [`Auto-compact at 120k for ${KEY}. Saved to settings.json.\n`]);
	});

	it("completes presets for the model's window, from the smallest that works", async () => {
		const h = harness();
		await h.emit("session_start");
		assert.deepEqual(
			h.complete("").map((c: any) => c.value),
			["auto", "64k", "100k", "150k", "on", "off"],
		);
		assert.deepEqual(h.complete("1").map((c: any) => c.value), ["100k", "150k"]);
		assert.equal(h.complete("zz"), null);
		h.ctx.getSystemPrompt = () => "x".repeat(160_000); // a 40k base: the smallest threshold is 92k
		assert.deepEqual(h.complete("").map((c: any) => c.value), ["auto", "100k", "150k", "on", "off"]);
	});

	it("/config has the switch; the per-model threshold stays with /autocompact", async () => {
		const h = harness();
		await h.emit("session_start");
		const items = h.section().items();
		assert.equal(h.section().order, 30);
		assert.deepEqual(items.map((i: any) => i.id), ["enabled"]);
		const [enabled] = items;
		assert.equal(enabled.value, "on");
		assert.equal(enabled.reload, true);
		assert.equal(enabled.set("off"), undefined);
		assert.deepEqual(file(), { theme: "dark", compaction: { enabled: false } });
		assert.equal(h.section().items()[0].value, "off");
		assert.equal(h.reloads(), 0); // /config reloads once, on close
	});
});

describe("with pi", () => {
	const exec = promisify(execFile);
	/** `pi -p` reads piped stdin as part of the prompt, so close it. */
	const run = (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; encoding: "utf8" }) => {
		const p = exec(file, args, opts);
		p.child.stdin?.end();
		return p;
	};
	let stub: Stub;
	let work = 0;
	let turns = 24;
	/** Characters of output each turn: two per "x ". */
	let output = 16_000;
	before(async () => {
		stub = await startStub(
			async (messages) => {
				const system = JSON.stringify(messages[0]?.content ?? "").slice(0, 300);
				if (/summar/i.test(system)) return { text: `## Goal\nKeep working.\n## Progress\n${"- step done\n".repeat(60)}` };
				if (work < turns) {
					work++;
					return { tool: "bash", args: { command: `python3 -c 'print(("turn ${work} " + "x " * ${output / 2}))'` } };
				}
				return { text: "done" };
			},
			{ realUsage: true, contextWindow: 200_000 },
		);
	});
	after(() => stub.close());

	/** `/autocompact <threshold>`, then one run of `turns` tool turns: the settings saved, the context before each request ("C" for a compaction), and stderr. */
	async function session(threshold: string) {
		const cwd = mkdtempSync(join(tmpdir(), "autocompact-e2e-"));
		const sessions = mkdtempSync(join(tmpdir(), "autocompact-e2e-sessions-"));
		// A 12k-token project file in every system prompt, on top of pi's prompt and the four packages' tools.
		writeFileSync(join(cwd, "AGENTS.md"), `# Notes\n${"Keep the code tidy and tested. ".repeat(1550)}`);
		work = 0;
		try {
			const opts = { cwd, env: stub.env, timeout: 120_000, encoding: "utf8" as const };
			const set = await run("pi", ["-p", "-a", "--no-session", `/autocompact ${threshold}`], opts);
			const saved = JSON.parse(readFileSync(join(stub.agentDir, "settings.json"), "utf8")).compaction.modelOverrides["stub/echo"];
			const { stderr } = await run("pi", ["-p", "-a", "--session-dir", sessions, "Do the work."], opts);
			const entries = readFileSync(join(sessions, readdirSync(sessions)[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const contexts: (number | "C")[] = [];
			for (const e of entries) {
				if (e.type === "compaction") contexts.push("C");
				else if (e.type === "message" && e.message.role === "assistant") contexts.push(e.message.usage.input);
			}
			const shown = contexts.map((c) => (c === "C" ? "C" : `${Math.round(c / 1000)}k`)).join(" ");
			if (process.env.SHOW) console.log(saved, shown, stderr);
			return { set: set.stderr, saved, contexts, shown, stderr };
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(sessions, { recursive: true, force: true });
		}
	}

	it("a planned threshold compacts there, and each compaction makes room", { timeout: 240_000 }, async () => {
		turns = 24;
		output = 16_000; // about 4k tokens a turn
		const { set, saved, contexts, shown, stderr } = await session("50k");
		assert.match(set, /^Auto-compact at 50k for stub\/echo, keeping the last \d+(\.\d)?k of the conversation .*\. Saved to settings\.json\.$/m);
		assert.equal(saved.reserveTokens, 150_000);
		assert.ok(saved.keepRecentTokens < 20_000);
		const compactions = contexts.filter((c) => c === "C").length;
		assert.ok(compactions >= 2, `compacted ${compactions} times: ${shown}`);
		assert.ok(compactions <= turns / 4, `compacted every few turns, not every turn: ${shown}`);
		contexts.forEach((c, i) => {
			if (c !== "C") return;
			const before = contexts[i - 1] as number;
			const after = contexts[i + 1] as number;
			assert.ok(before >= 46_000 && before <= 54_000, `compacted near 50k, not at ${before}`);
			assert.ok(after <= 25_000 + 1_000, `left at most half the threshold, not ${after}: ${shown}`);
		});
		assert.doesNotMatch(stderr, /run again soon/);
	});

	it("warns when compaction keeps a large output whole, with a threshold that fits it", { timeout: 240_000 }, async () => {
		turns = 12;
		output = 48_000; // about 12k tokens a turn, more than the kept budget: pi keeps the newest whole
		const { contexts, shown, stderr } = await session("50k");
		const warning = stderr.match(/^Compaction left (\d+)k of the 50k threshold for stub\/echo, so it will run again soon\. Raise it to at least (\d+)k: \/autocompact \2k\.$/m);
		assert.ok(warning, `no warning: ${stderr} ${shown}`);
		assert.equal(stderr.match(/run again soon/g)!.length, 1);
		const [left, need] = [Number(warning[1]), Number(warning[2])];
		assert.ok(left >= 37 && need >= 2 * left, `${left}k left, ${need}k suggested`);
		assert.ok(contexts.includes("C"), shown);

		// Taking the advice: compactions come several turns apart, and no warning.
		const fixed = await session(`${need}k`);
		assert.doesNotMatch(fixed.stderr, /run again soon/, fixed.shown);
		const gaps = fixed.shown.split(" C ").slice(1, -1).map((run) => run.split(" ").length);
		assert.ok(fixed.contexts.includes("C") && gaps.every((n) => n >= 3), `turns between compactions: ${fixed.shown}`);
	});
});
