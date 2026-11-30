/**
 * Pure parts of the autocompact extension. pi compacts when the context passes
 * `contextWindow - reserveTokens`; a threshold here is that point, stored as
 * pi's own per-model `compaction.modelOverrides["provider/id"].reserveTokens`.
 *
 * A threshold is only useful if compaction can get well under it. After a
 * compaction the context holds the base (system prompt and tool definitions,
 * sent with every request), the summary, and the last `keepRecentTokens` of
 * the conversation. If that is close to the threshold, pi compacts again
 * within a turn or two, paying for a summary each time. So a plan keeps at
 * least half the threshold free after each compaction, lowering this model's
 * `keepRecentTokens` when pi's would not fit.
 *
 * No pi runtime imports, so everything here runs under `node --test`.
 */

/** pi's built-in `compaction.reserveTokens` and `keepRecentTokens`. */
export const DEFAULT_RESERVE = 16_384;
export const DEFAULT_KEEP_RECENT = 20_000;
/** Room for the summary pi writes (a structured page, usually 1–3k tokens). */
export const SUMMARY_ROOM = 4_000;
/** The least of the recent conversation worth keeping verbatim. */
export const MIN_KEEP = 2_000;

export const USAGE = "Usage: /autocompact [<tokens> | <percent>% | auto | on | off]";

export type Command =
	| { kind: "status" }
	| { kind: "set"; tokens: number }
	| { kind: "auto" }
	| { kind: "enable"; enabled: boolean }
	| { kind: "error"; message: string };

/** `200k`, `1.5M`, `150000`, `150_000`. */
export function parseTokens(text: string): number | undefined {
	const m = text
		.trim()
		.toLowerCase()
		.replace(/[_,]/g, "")
		.match(/^(\d+(?:\.\d+)?)\s*([km]?)(?:\s*tokens?)?$/);
	if (!m) return undefined;
	const n = Number(m[1]) * (m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1);
	return Number.isFinite(n) ? Math.round(n) : undefined;
}

export function parseCommand(args: string, contextWindow: number): Command {
	const text = args.trim().toLowerCase();
	if (!text || text === "status") return { kind: "status" };
	if (text === "auto" || text === "default" || text === "reset") return { kind: "auto" };
	if (text === "on" || text === "off") return { kind: "enable", enabled: text === "on" };
	// The threshold is stored as window minus reserve, and pi compacts at a threshold only on a known window.
	if (!(contextWindow > 0))
		return { kind: "error", message: "This model's context window is unknown, so it has no threshold to set." };
	let tokens: number | undefined;
	const pct = text.match(/^(\d+(?:\.\d+)?)\s*%$/);
	if (pct) {
		const p = Number(pct[1]);
		if (!(p > 0 && p <= 100)) return { kind: "error", message: "A percentage is between 1% and 100%." };
		tokens = Math.round((contextWindow * p) / 100);
	} else tokens = parseTokens(text);
	if (tokens === undefined || tokens <= 0) return { kind: "error", message: USAGE };
	if (tokens > contextWindow)
		return { kind: "error", message: `${formatTokens(tokens)} is more than this model's ${formatTokens(contextWindow)} context window.` };
	return { kind: "set", tokens };
}

/** Tokens every request carries before the conversation: the system prompt and the tool definitions (chars / 4, like pi's estimates). */
export function baseTokens(systemPrompt: string, tools: unknown[]): number {
	return Math.ceil((systemPrompt.length + JSON.stringify(tools).length) / 4);
}

/** The smallest threshold that leaves half of itself free after a compaction keeping `MIN_KEEP`. */
export function minThreshold(base: number): number {
	return Math.ceil((2 * (base + SUMMARY_ROOM + MIN_KEEP)) / 1000) * 1000;
}

export interface Plan {
	reserve: number;
	/** This model's `keepRecentTokens` to write, or undefined for pi's own. */
	keepRecent: number | undefined;
	/** What compaction keeps verbatim. */
	kept: number;
	/** About where each compaction leaves the context. */
	after: number;
}

/**
 * How to compact at `threshold`: keep as much recent conversation as pi would
 * (`keep`), or this model's larger setting (`modelKeep`), but no more than
 * leaves half the threshold free.
 */
export function plan(threshold: number, contextWindow: number, base: number, keep: number, modelKeep?: number): Plan | { error: string } {
	const room = Math.floor(threshold / 2) - base - SUMMARY_ROOM;
	if (room < MIN_KEEP)
		return {
			error: `At ${formatTokens(threshold)}, compaction could not make room: every request carries about ${formatTokens(base)} of system prompt and tool definitions, plus the summary and the last ${formatTokens(MIN_KEEP)} of the conversation, and that must stay under half the threshold. The smallest threshold for this model is ${formatTokens(minThreshold(base))}.`,
		};
	const kept = Math.min(Math.max(keep, modelKeep ?? 0), Math.floor(room / 1000) * 1000);
	return { reserve: contextWindow - threshold, keepRecent: kept === keep ? undefined : kept, kept, after: base + SUMMARY_ROOM + kept };
}

/** pi's compaction settings for one model, resolved like pi does (override, ordinary, default). */
export interface Resolved {
	enabled: boolean;
	reserve: number;
	/** What compaction keeps for this model. */
	keepRecent: number;
	/** The ordinary `keepRecentTokens`, without this model's override. */
	keep: number;
	/** This model's own `keepRecentTokens`, if set. */
	modelKeep: number | undefined;
	/** The reserve comes from this model's override. */
	perModel: boolean;
}

export function resolve(compaction: unknown, modelKey: string | undefined): Resolved {
	const c = (compaction && typeof compaction === "object" ? compaction : {}) as Record<string, any>;
	const override = modelKey ? c.modelOverrides?.[modelKey] : undefined;
	const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
	const perModel = num(override?.reserveTokens);
	const keep = num(c.keepRecentTokens) ?? DEFAULT_KEEP_RECENT;
	const modelKeep = num(override?.keepRecentTokens);
	return {
		enabled: c.enabled !== false,
		reserve: perModel ?? num(c.reserveTokens) ?? DEFAULT_RESERVE,
		keepRecent: modelKeep ?? keep,
		keep,
		modelKeep,
		perModel: perModel !== undefined,
	};
}

/**
 * Set one model's `reserveTokens` and `keepRecentTokens` in a settings object
 * (undefined removes a value), keeping its other keys and pruning empty objects.
 */
export function applyModel(
	settings: Record<string, any>,
	modelKey: string,
	values: { reserveTokens: number | undefined; keepRecentTokens: number | undefined },
): void {
	const compaction = settings.compaction && typeof settings.compaction === "object" ? settings.compaction : {};
	const overrides =
		compaction.modelOverrides && typeof compaction.modelOverrides === "object" ? compaction.modelOverrides : {};
	const entry = overrides[modelKey] && typeof overrides[modelKey] === "object" ? overrides[modelKey] : {};
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete entry[key];
		else entry[key] = value;
	}
	if (Object.keys(entry).length) overrides[modelKey] = entry;
	else delete overrides[modelKey];
	if (Object.keys(overrides).length) compaction.modelOverrides = overrides;
	else delete compaction.modelOverrides;
	if (Object.keys(compaction).length) settings.compaction = compaction;
	else delete settings.compaction;
}

/** Like pi's footer: 950, 1.2k, 45k, 1.3M. */
export function formatTokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/**
 * Thresholds offered as completions: round sizes from `min` to below pi's
 * default point, and half and three quarters of the window.
 */
export function presets(contextWindow: number, min = 0): string[] {
	if (!(contextWindow > 0)) return ["auto"];
	const sizes = [64_000, 100_000, 150_000, 200_000, 300_000, 400_000, 500_000, 750_000];
	const half = parseTokens(formatTokens(Math.round(contextWindow / 2)))!;
	const most = parseTokens(formatTokens(Math.round(contextWindow * 0.75)))!;
	const fits = [...new Set([...sizes, half, most])]
		.filter((s) => s >= min && s < contextWindow - DEFAULT_RESERVE)
		.sort((a, b) => a - b);
	return ["auto", ...new Set(fits.map(formatTokens))];
}
