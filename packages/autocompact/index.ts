/**
 * autocompact — choose when pi compacts, per model.
 *
 * pi compacts when the context passes `contextWindow - reserveTokens`, and
 * takes per-model values from `compaction.modelOverrides`. `/autocompact 200k`
 * stores that reserve for the current model in settings.json, so pi's own
 * compaction does the work: between turns, before prompts, on overflow, with
 * its summary format, hooks and UI. The reserve only moves the trigger; to
 * make a low threshold work, the model's `keepRecentTokens` is lowered when
 * pi's would leave less than half the threshold free after a compaction (see
 * core.ts). pi reads settings at start and on `/reload`; the command reloads
 * right away when no run or background task would be interrupted.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_EVENT, type ConfigCollector, type ConfigItem, projectSetting, readSection, updateSettings } from "@hitori-chan/pi-settings";
import {
	applyModel,
	baseTokens,
	formatTokens,
	minThreshold,
	parseCommand,
	type Plan,
	plan,
	presets,
	type Resolved,
	resolve,
	SUMMARY_ROOM,
	USAGE,
} from "./core.ts";

export default function (pi: ExtensionAPI) {
	let session: ExtensionContext | undefined;
	/** Background tasks running (from the tasks extension); a reload would stop them. */
	let running = 0;
	/** A compaction ran; the next context reading shows how much room it made. */
	let compacted = false;
	/** Models already warned that compaction leaves too little room, this session. */
	const warned = new Set<string>();

	const keyOf = (ctx: ExtensionContext) => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
	/** What pi uses now: the settings it loaded at start or on the last /reload. */
	const live = (ctx: ExtensionContext) => resolve(pi.getSettings().compaction, keyOf(ctx));
	/** What settings.json says now. */
	const saved = (ctx: ExtensionContext) => resolve(readSection("compaction", ctx).value, keyOf(ctx));
	const windowOf = (ctx: ExtensionContext) => ctx.model?.contextWindow ?? 0;
	const thresholdOf = (ctx: ExtensionContext, r: Resolved) => Math.max(0, windowOf(ctx) - r.reserve);
	const same = (a: Resolved, b: Resolved) =>
		a.enabled === b.enabled && a.reserve === b.reserve && a.keepRecent === b.keepRecent;

	/** The system prompt and the definitions of the tools declared to the model: sent with every request. */
	function base(ctx: ExtensionContext): number {
		const active = new Set(pi.getActiveTools());
		const tools = pi
			.getAllTools()
			.filter((t) => active.has(t.name))
			.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
		return baseTokens(ctx.getSystemPrompt(), tools);
	}

	function describe(ctx: ExtensionContext, r: Resolved): string {
		const window = windowOf(ctx);
		if (!r.enabled) return "off";
		if (!(window > 0)) return `at window − ${formatTokens(r.reserve)}`;
		const at = thresholdOf(ctx, r);
		const pct = Math.round((at / window) * 100);
		return `at ${formatTokens(at)} (${pct}% of ${formatTokens(window)})${r.perModel ? "" : ", pi's default"}, keeping the last ${formatTokens(r.keepRecent)}`;
	}

	/** `auto-compact 143k/200k` in the footer when a model threshold is set; pi's footer covers the default. */
	function showStatus(ctx: ExtensionContext) {
		session = ctx;
		if (!ctx.hasUI) return;
		const r = live(ctx);
		if (!r.enabled || !r.perModel || !(windowOf(ctx) > 0)) return ctx.ui.setStatus("autocompact", undefined);
		const at = thresholdOf(ctx, r);
		const used = ctx.getContextUsage()?.tokens ?? 0;
		const color = used >= at * 0.9 ? "warning" : "muted";
		ctx.ui.setStatus("autocompact", ctx.ui.theme.fg(color, `auto-compact ${formatTokens(used)}/${formatTokens(at)}`));
	}

	/** Save a threshold for the current model with what compaction keeps; an error if it cannot work. */
	function setThreshold(ctx: ExtensionContext, key: string, tokens: number): Plan | { error: string } {
		const disk = saved(ctx);
		const p = plan(tokens, windowOf(ctx), base(ctx), disk.keep, disk.modelKeep);
		if ("error" in p) return p;
		updateSettings((s) => applyModel(s, key, { reserveTokens: p.reserve, keepRecentTokens: p.keepRecent }));
		return p;
	}

	/** Where each compaction leaves the context at this model's threshold, and what to do when that is too close to it. */
	function room(ctx: ExtensionContext, r: Resolved): string {
		const at = thresholdOf(ctx, r);
		const b = base(ctx);
		const after = b + SUMMARY_ROOM + r.keepRecent;
		const parts = `${formatTokens(b)} of system prompt and tools, the summary, and the last ${formatTokens(r.keepRecent)} of the conversation`;
		if (after <= at / 2) return `Each compaction leaves about ${formatTokens(after)}: ${parts}.`;
		const p = plan(at, windowOf(ctx), b, r.keep, r.modelKeep);
		if ("error" in p) return `This threshold is too low now. ${p.error}`;
		return `Each compaction leaves about ${formatTokens(after)} of ${formatTokens(at)} (${parts}), so it runs again soon. /autocompact ${formatTokens(at)} keeps the last ${formatTokens(p.kept)} instead.`;
	}

	/** Back to pi's defaults for the model: its reserve and what compaction keeps. */
	function clearThreshold(key: string) {
		updateSettings((s) => applyModel(s, key, { reserveTokens: undefined, keepRecentTokens: undefined }));
	}

	/** Settings are written to the global file; a trusted project's value for the same key wins. */
	function overridden(ctx: ExtensionContext, setting: "threshold" | "enabled"): string | undefined {
		const key = keyOf(ctx) ?? "";
		const fields = setting === "enabled" ? ["enabled"] : ["reserveTokens", "keepRecentTokens"];
		for (const field of fields) {
			const path = setting === "enabled" ? ["compaction", field] : ["compaction", "modelOverrides", key, field];
			const file = projectSetting(path, ctx);
			const name = setting === "enabled" ? "compaction.enabled" : `compaction.modelOverrides["${key}"].${field}`;
			if (file) return `Saved to settings.json, but ${file} sets ${name} for this project, and that wins here.`;
		}
		return undefined;
	}

	function setEnabled(enabled: boolean) {
		updateSettings((s) => {
			s.compaction = { ...(s.compaction && typeof s.compaction === "object" ? s.compaction : {}), enabled };
		});
	}

	/** Make pi read the new settings: reload now if nothing is lost, else say when it applies. */
	async function apply(ctx: ExtensionCommandContext, done: string, notify: (text: string) => void) {
		if (same(live(ctx), saved(ctx))) return notify(`${done}.`);
		if (ctx.mode === "print" || ctx.mode === "json") return notify(`${done}. Saved to settings.json.`);
		if (ctx.isIdle() && running === 0) {
			notify(`${done}. Reloading to apply it.`);
			await ctx.reload();
			return;
		}
		const when = !ctx.isIdle()
			? "run /reload once this run ends"
			: `run /reload when convenient; it stops the ${running} running background task${running === 1 ? "" : "s"}`;
		notify(`${done}. Saved to settings.json; pi uses it after a reload: ${when}.`);
	}

	pi.registerCommand("autocompact", {
		description: "When pi compacts the context, for this model: /autocompact [200k | 60% | auto | on | off]",
		getArgumentCompletions: (prefix) => {
			const ctx = session;
			const options = [
				...(ctx ? presets(windowOf(ctx), minThreshold(base(ctx))) : ["auto"]),
				"on",
				"off",
			].filter((v) => !prefix.includes(" ") && v.toLowerCase().startsWith(prefix.toLowerCase()));
			return options.length ? options.map((v) => ({ value: v, label: v })) : null;
		},
		handler: async (args, ctx) => {
			const notify = (text: string, level: "info" | "warning" = "info") => {
				if (ctx.hasUI) ctx.ui.notify(text, level);
				else process.stderr.write(`${text}\n`);
			};
			const key = keyOf(ctx);
			if (!key) return notify("No model selected.", "warning");
			const now = live(ctx);
			const cmd = parseCommand(args, windowOf(ctx));
			if (cmd.kind === "error") return notify(cmd.message, "warning");
			if (cmd.kind === "status") {
				const disk = saved(ctx);
				const used = ctx.getContextUsage()?.tokens;
				const lines = [`Auto-compact for ${key}: ${describe(ctx, now)}`];
				if (now.enabled && now.perModel && windowOf(ctx) > 0) lines.push(room(ctx, now));
				if (now.enabled && used !== undefined && used !== null && windowOf(ctx) > 0) {
					const left = thresholdOf(ctx, now) - used;
					lines.push(`Context: ${formatTokens(used)}, ${left > 0 ? `${formatTokens(left)} before compaction` : "compacts before the next request"}`);
				}
				if (!same(now, disk)) lines.push(`settings.json says ${describe(ctx, disk)}; pi uses it after /reload.`);
				const project = projectSetting(["compaction"], ctx);
				if (project) lines.push(`${project} sets compaction values for this project, which win over the global file.`);
				lines.push(USAGE);
				return notify(lines.join("\n"));
			}
			let result: Plan | undefined;
			try {
				if (cmd.kind === "set") {
					const p = setThreshold(ctx, key, cmd.tokens);
					if ("error" in p) return notify(p.error, "warning");
					result = p;
				} else if (cmd.kind === "auto") clearThreshold(key);
				else setEnabled(cmd.enabled);
			} catch (err) {
				return notify(`Could not save settings.json: ${err instanceof Error ? err.message : err}`, "warning");
			}
			const project = overridden(ctx, cmd.kind === "enable" ? "enabled" : "threshold");
			if (project) return notify(project, "warning");
			const kept =
				result?.keepRecent === undefined
					? ""
					: `, keeping the last ${formatTokens(result.kept)} of the conversation (less than compaction.keepRecentTokens, so each compaction frees at least half)`;
			const done =
				cmd.kind === "set"
					? `Auto-compact at ${formatTokens(cmd.tokens)} for ${key}${kept}`
					: cmd.kind === "auto"
						? `Auto-compact back to pi's default for ${key}`
						: `Auto-compact ${cmd.enabled ? "on" : "off"}`;
			await apply(ctx, done, notify);
		},
	});

	// -------------------------------------------------------------------------
	// /config
	// -------------------------------------------------------------------------

	/** The global switch; the threshold is per model, so it stays with `/autocompact`. */
	function configItems(): ConfigItem[] {
		const ctx = session;
		if (!ctx) return [];
		return [
			{
				id: "enabled",
				label: "Enabled",
				description: "Summarize older messages when the context passes the threshold (pi's compaction.enabled). The threshold is per model: /autocompact.",
				value: saved(ctx).enabled ? "on" : "off",
				values: ["on", "off"],
				reload: true,
				set: (v) => {
					setEnabled(v === "on");
					return overridden(ctx, "enabled");
				},
			},
		];
	}

	pi.events.on(CONFIG_EVENT, (collect) =>
		(collect as ConfigCollector)({ id: "autocompact", title: "Auto-compact", order: 30, items: configItems }),
	);

	// -------------------------------------------------------------------------
	// Lifecycle
	// -------------------------------------------------------------------------

	/**
	 * After a compaction, the first context reading shows how much room it
	 * made. Near the threshold, the next compaction comes within a turn or two
	 * (the base grew, or the estimate was off): say so once per model.
	 */
	function checkRoom(ctx: ExtensionContext) {
		const used = ctx.getContextUsage()?.tokens;
		if (used === null || used === undefined) return; // no reading yet
		compacted = false;
		const key = keyOf(ctx);
		const r = live(ctx);
		if (!key || !r.enabled || !r.perModel || warned.has(key) || !(windowOf(ctx) > 0)) return;
		const at = thresholdOf(ctx, r);
		if (used < at * 0.75) return;
		warned.add(key);
		// pi keeps at least keepRecentTokens, up to the next message boundary, so one large message can stay whole.
		const need = Math.max(minThreshold(base(ctx)), Math.ceil((2 * used) / 1000) * 1000);
		const fix =
			need < windowOf(ctx)
				? `Raise it to at least ${formatTokens(need)}: /autocompact ${formatTokens(need)}.`
				: "What each compaction keeps takes over half of this model's context window.";
		const text = `Compaction left ${formatTokens(used)} of the ${formatTokens(at)} threshold for ${key}, so it will run again soon. ${fix}`;
		if (ctx.hasUI) ctx.ui.notify(text, "warning");
		else process.stderr.write(`${text}\n`);
	}

	pi.events.on("tasks:running", (list) => {
		running = Array.isArray(list) ? list.length : 0;
	});
	pi.on("session_start", (_event, ctx) => showStatus(ctx));
	pi.on("model_select", (_event, ctx) => showStatus(ctx));
	pi.on("turn_end", (_event, ctx) => {
		showStatus(ctx);
		if (compacted) checkRoom(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => showStatus(ctx));
	pi.on("session_compact", (_event, ctx) => {
		compacted = true;
		showStatus(ctx);
	});
	pi.on("session_tree", (_event, ctx) => showStatus(ctx));
	pi.on("session_shutdown", () => {
		session = undefined;
		compacted = false;
	});
}
