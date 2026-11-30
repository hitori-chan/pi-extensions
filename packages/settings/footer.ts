/**
 * The footer: pi's own, with two things its status line can't do: statuses
 * at its right end, and rows under it. Every package that uses it installs it
 * at session start (pi keeps one footer; the copies are alike, the last one
 * stays) and adds its part when the footer emits FOOTER_EVENT on each render,
 * the way `/config` collects its sections.
 */

import { type ExtensionAPI, type ExtensionContext, FooterComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { readSection } from "./index.ts";

/** `pi.events` channel: the footer emits a `(part) => void` collector on each render. */
export const FOOTER_EVENT = "footer:collect";

export interface FooterPart {
	/** Keys of `ctx.ui.setStatus` texts drawn at the right end of the status line. */
	right?: string[];
	/** Lines under the status line, after a blank one. */
	rows?: (width: number, theme: Theme) => string[];
}

export type FooterCollector = (part: FooterPart) => void;

/** How often the footer rereads `compaction.enabled` for pi's `(auto)` mark. */
const SETTINGS_TTL_MS = 3000;

/** Install the footer in the TUI; returns a function that redraws it. */
export function installFooter(pi: ExtensionAPI, ctx: ExtensionContext): () => void {
	if (ctx.mode !== "tui") return () => {};
	let tui: TUI | undefined;
	ctx.ui.setFooter((t, theme, data) => {
		tui = t;
		return footer(pi, ctx, theme, data as never);
	});
	return () => tui?.requestRender();
}

interface FooterData {
	getExtensionStatuses(): ReadonlyMap<string, string>;
}

function footer(pi: ExtensionAPI, ctx: ExtensionContext, theme: Theme, data: FooterData): Component & { dispose(): void } {
	// pi's footer reads these from its session; an extension has them on its context.
	const session = {
		get model() {
			return ctx.model;
		},
		state: {
			get model() {
				return ctx.model;
			},
			get thinkingLevel() {
				return pi.getThinkingLevel();
			},
		},
		get sessionManager() {
			return ctx.sessionManager;
		},
		routedModel: undefined,
		getContextUsage: () => ctx.getContextUsage(),
		modelRuntime: {
			isUsingSubscription: (provider: string) => {
				const model = ctx.model;
				if (model?.provider !== provider || !ctx.modelRegistry.isUsingOAuth(model)) return false;
				const p = ctx.modelRegistry.getProvider(provider) as { auth?: { oauth?: { isSubscription?: boolean } } } | undefined;
				return p?.auth?.oauth?.isSubscription === true;
			},
		},
	};
	const native = new FooterComponent(session as never, data as never);
	let checked = 0;
	return {
		render(width: number): string[] {
			const now = Date.now();
			if (now - checked > SETTINGS_TTL_MS) {
				checked = now;
				native.setAutoCompactEnabled(readSection("compaction", ctx).value?.enabled !== false);
			}
			const statuses = data.getExtensionStatuses();
			const lines = native.render(width);
			if (statuses.size) lines.pop(); // pi's status line, drawn again below

			const parts: FooterPart[] = [];
			pi.events.emit(FOOTER_EVENT, ((part) => void parts.push(part)) satisfies FooterCollector);
			const rightKeys = new Set(parts.flatMap((p) => p.right ?? []));
			const left: string[] = [];
			const right: string[] = [];
			for (const [key, text] of [...statuses].sort(([a], [b]) => a.localeCompare(b))) {
				const t = oneLine(text);
				if (t) (rightKeys.has(key) ? right : left).push(t);
			}
			const sep = theme.fg("dim", " • ");
			if (left.length || right.length) lines.push(spread(left.join(sep), right.join(sep), width, theme));

			const rows = parts.flatMap((p) => p.rows?.(width, theme) ?? []);
			if (rows.length) lines.push("", ...rows.map((row) => truncateToWidth(row, width)));
			return lines;
		},
		invalidate: () => native.invalidate(),
		dispose: () => native.dispose(),
	};
}

/** pi's cleanup of a status text: one line, single spaces. */
const oneLine = (text: string) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();

/** `left` and `right` on one line; the left side gives way first. */
function spread(left: string, right: string, width: number, theme: Theme): string {
	const ellipsis = theme.fg("dim", "...");
	if (!right) return truncateToWidth(left, width, ellipsis);
	const r = truncateToWidth(right, width, ellipsis);
	const room = width - visibleWidth(r) - 2;
	const l = left && room > 0 ? truncateToWidth(left, room, ellipsis) : "";
	return l + " ".repeat(Math.max(0, width - visibleWidth(l) - visibleWidth(r))) + r;
}
