import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FOOTER_EVENT, type FooterPart, installFooter } from "./index.ts";

const DIR = mkdtempSync(join(tmpdir(), "footer-test-"));
process.env.PI_CODING_AGENT_DIR = DIR;
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
initTheme("dark");

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function harness(o: { mode?: string; statuses?: [string, string][]; parts?: FooterPart[] } = {}) {
	const handlers: ((data: unknown) => void)[] = [];
	const pi: any = {
		events: {
			on: (_channel: string, h: (data: unknown) => void) => void handlers.push(h),
			emit: (channel: string, data: unknown) => channel === FOOTER_EVENT && handlers.forEach((h) => h(data)),
		},
		getThinkingLevel: () => "high",
	};
	for (const part of o.parts ?? []) pi.events.on(FOOTER_EVENT, (collect: any) => collect(part));
	let factory: any;
	let renders = 0;
	const ctx: any = {
		mode: o.mode ?? "tui",
		cwd: "/tmp/proj",
		isProjectTrusted: () => false,
		model: { provider: "p", id: "claude-x", reasoning: true, contextWindow: 200_000 },
		modelRegistry: { isUsingOAuth: () => false, getProvider: () => undefined },
		getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
		sessionManager: {
			getEntryCount: () => 0,
			getSessionId: () => "s",
			getLeafId: () => null,
			getEntries: () => [],
			getCwd: () => "/tmp/proj",
			getSessionName: () => undefined,
		},
		ui: { setFooter: (f: any) => void (factory = f) },
	};
	const statuses = new Map(o.statuses ?? []);
	const data = { getExtensionStatuses: () => statuses, getGitBranch: () => "main", getAvailableProviderCount: () => 1 };
	const redraw = installFooter(pi, ctx);
	const theme = { fg: (_color: string, text: string) => text };
	const component = factory?.({ requestRender: () => void renders++ }, theme, data);
	return {
		installed: !!factory,
		redraw,
		renders: () => renders,
		render: (width: number) => component.render(width) as string[],
	};
}

describe("footer", () => {
	beforeEach(() => rmSync(join(DIR, "settings.json"), { force: true }));

	it("keeps pi's two lines; joins statuses with •, the right keys at the end, rows below", () => {
		const h = harness({
			statuses: [
				["tasks", "2 shells • 1 monitor"],
				["goal", "◎ /goal active (4h)"],
				["mcp", "mcp:\n3 servers"],
			],
			parts: [{ right: ["goal"] }, { rows: (width) => ["○ general-purpose  Scan the repo", "x".repeat(width + 5)] }],
		});
		const lines = h.render(96);
		assert.deepEqual(lines.slice(0, 2).map(plain), [
			"/tmp/proj (main)",
			`25.0%/200k (auto)${" ".repeat(96 - 17 - 15)}claude-x • high`,
		]);
		const status = plain(lines[2]);
		assert.equal(status, `mcp: 3 servers • 2 shells • 1 monitor${" ".repeat(96 - 37 - 19)}◎ /goal active (4h)`);
		assert.deepEqual(lines.slice(3, 5).map(plain), ["", "○ general-purpose  Scan the repo"]);
		assert.equal(lines.length, 6);
		assert.ok(lines.every((l) => visibleWidth(l) <= 96));
		h.redraw();
		assert.equal(h.renders(), 1);
	});

	it("no status line without statuses; a narrow one keeps the right side", () => {
		assert.equal(harness().render(80).length, 2);
		const h = harness({
			statuses: [
				["goal", "◎ /goal held (4h)"],
				["tasks", "12 shells • 3 monitors"],
			],
			parts: [{ right: ["goal"] }],
		});
		const status = plain(h.render(36)[2]);
		assert.equal(status, "12 shells • 3 ...  ◎ /goal held (4h)");
		assert.equal(plain(h.render(12)[2]), "◎ /goal h...");
	});

	it("pi's (auto) follows compaction.enabled in settings.json", () => {
		writeFileSync(join(DIR, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
		assert.match(plain(harness().render(80)[1]), /^25\.0%\/200k {2,}claude-x • high$/);
	});

	it("is not installed outside the TUI", () => {
		const h = harness({ mode: "rpc" });
		assert.equal(h.installed, false);
		h.redraw();
	});
});
