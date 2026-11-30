import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "config-test-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.on("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

const { initTheme } = await import("@earendil-works/pi-coding-agent");
const { getKeybindings } = await import("@earendil-works/pi-tui");
const { CONFIG_EVENT } = await import("@hitori-chan/pi-settings");
const { default: configExtension } = await import("./index.ts");
initTheme("dark");

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

function harness(mode = "tui") {
	const channels = new Map<string, ((data: any) => void)[]>();
	const commands = new Map<string, any>();
	const notes: { text: string; level: string }[] = [];
	const calls: string[] = [];
	let view: any;
	let idle = true;
	let reloads = 0;
	const pi: any = {
		registerCommand: (name: string, c: any) => void commands.set(name, c),
		events: {
			emit: (channel: string, data: any) => {
				for (const h of channels.get(channel) ?? []) h(data);
			},
			on: (channel: string, h: (data: any) => void) => void channels.set(channel, [...(channels.get(channel) ?? []), h]),
		},
	};
	// Two extensions' sections, registered out of order.
	const state = { pick: "x", sw: "on", strict: "a" };
	pi.events.on(CONFIG_EVENT, (collect: any) =>
		collect({
			id: "b",
			title: "Beta",
			order: 20,
			items: () => [
				{ id: "sw", label: "Switch", description: "Turns it.", value: state.sw, values: ["on", "off"], reload: true, set: (v: string) => {
					calls.push(`sw=${v}`);
					state.sw = v;
				} },
				{
					id: "strict",
					label: "Strict",
					description: "Only a.",
					value: state.strict,
					values: ["a", "b"],
					set: (v: string) => {
						calls.push(`strict=${v}`);
						if (v !== "a") return `${v} is not allowed`;
					},
				},
				{
					id: "broken",
					label: "Broken",
					description: "Cannot be saved.",
					value: "x",
					values: ["x", "y"],
					set: (v: string) => {
						calls.push(`broken=${v}`);
						throw new Error("disk full");
					},
				},
			],
		}),
	);
	pi.events.on(CONFIG_EVENT, (collect: any) =>
		collect({
			id: "a",
			title: "Alpha",
			order: 10,
			items: () => [
				{
					id: "pick",
					label: "Pick",
					description: "Choose one.",
					value: state.pick === "y" ? "Why" : "Ex",
					choices: () => [
						{ value: "x", label: "Ex" },
						{ value: "y", label: "Why" },
					],
					set: (v: string) => {
						calls.push(`pick=${v}`);
						state.pick = v;
					},
				},
			],
		}),
	);
	configExtension(pi);
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	const ctx: any = {
		mode,
		hasUI: mode === "tui",
		isIdle: () => idle,
		reload: async () => void reloads++,
		ui: {
			notify: (text: string, level: string) => void notes.push({ text, level }),
			custom: (factory: any) =>
				new Promise<void>((resolve) => {
					view = factory({ requestRender: () => {} }, theme, getKeybindings(), () => resolve());
				}),
		},
	};
	return {
		pi,
		calls,
		notes,
		open: () => commands.get("config").handler("", ctx) as Promise<void>,
		key: (...keys: string[]) => {
			for (const k of keys) view.handleInput(k);
		},
		screen: () => (view.render(100).join("\n") as string).replace(/\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07/g, ""),
		reloads: () => reloads,
		busy: () => void (idle = false),
	};
}

describe("/config", () => {
	it("lists every extension's items in order, saved in settings.json", async () => {
		const h = harness();
		const closed = h.open();
		const screen = h.screen();
		assert.match(screen, new RegExp(`Config  ${join(AGENT_DIR, "settings.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		const order = ["Alpha · Pick", "Beta · Switch", "Beta · Strict", "Beta · Broken"].map((l) => screen.indexOf(l));
		assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), screen);
		h.key(ESC);
		await closed;
		assert.equal(h.reloads(), 0);
		assert.deepEqual(h.notes, []);
	});

	it("cycles values, picks from lists, and reloads on close for settings pi reads", async () => {
		const h = harness();
		const closed = h.open();
		h.key(DOWN, ENTER); // Switch: on → off
		assert.deepEqual(h.calls, ["sw=off"]);
		assert.match(h.screen(), /Beta · Switch\s+off/);
		h.key(UP, ENTER); // Pick opens a list
		assert.match(h.screen(), /Alpha · Pick[\s\S]*Ex[\s\S]*Why[\s\S]*enter to select · esc to go back/);
		h.key(DOWN, ENTER);
		assert.deepEqual(h.calls, ["sw=off", "pick=y"]);
		assert.match(h.screen(), /Alpha · Pick\s+Why/); // the label, not the stored value
		h.key(ENTER, ESC); // open the list again, and go back without a change
		assert.deepEqual(h.calls, ["sw=off", "pick=y"]);
		h.key(ESC);
		await closed;
		assert.equal(h.reloads(), 1);
		assert.deepEqual(h.notes, [{ text: "Reloading so pi reads the new compaction settings.", level: "info" }]);
	});

	it("shows what was kept after a rejected value, and why, on close", async () => {
		const h = harness();
		const closed = h.open();
		h.key(DOWN, DOWN, ENTER); // Strict: a → b, rejected
		assert.match(h.screen(), /Beta · Strict\s+a/);
		h.key(ENTER); // cycling starts again from the kept a
		h.key(ESC);
		await closed;
		assert.deepEqual(h.calls, ["strict=b", "strict=b"]);
		assert.equal(h.reloads(), 0);
		assert.deepEqual(h.notes, [{ text: "b is not allowed\nb is not allowed", level: "warning" }]);
	});

	it("reports a failed save", async () => {
		const h = harness();
		const closed = h.open();
		// Search narrows the list; enter cycles the match.
		h.key(..."broken");
		assert.doesNotMatch(h.screen(), /Alpha · Pick/);
		h.key(ENTER);
		assert.match(h.screen(), /Beta · Broken\s+x/);
		h.key(ESC);
		await closed;
		assert.deepEqual(h.calls, ["broken=y"]);
		assert.equal(h.notes.length, 1);
		assert.equal(h.notes[0].level, "warning");
		assert.match(h.notes[0].text, /^Could not save \/.*\/settings\.json: disk full$/);
	});

	it("leaves the reload for later while the agent runs or background tasks would stop", async () => {
		const h = harness();
		h.busy();
		let closed = h.open();
		h.key(DOWN, ENTER, ESC);
		await closed;
		assert.equal(h.reloads(), 0);
		assert.match(h.notes.at(-1)!.text, /^Compaction changes are saved; pi uses them after \/reload\.$/);

		const t = harness();
		t.pi.events.emit("tasks:running", [{ id: "a" }]);
		closed = t.open();
		t.key(DOWN, ENTER, ESC);
		await closed;
		assert.equal(t.reloads(), 0);
		assert.match(t.notes.at(-1)!.text, /\(it stops the 1 running background task\)\.$/);
	});

	it("prints the values outside the TUI", async () => {
		const h = harness("print");
		await h.open();
		assert.deepEqual(h.notes, [{ text: "Alpha · Pick: Ex\nBeta · Switch: on\nBeta · Strict: a\nBeta · Broken: x", level: "info" }]);
	});
});
