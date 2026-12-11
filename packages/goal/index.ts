/**
 * goal — `/goal` for pi.
 *
 * `/goal <condition>` keeps the agent working until an independent evaluator,
 * judging only the conversation, says the condition holds (or that it cannot).
 * The worker never declares itself done; each "not met" reason becomes its
 * next instruction.
 *
 * The loop is pi's `agent_before_settle` boundary — pi's Stop hook: awaited,
 * after pi's own retries and compaction, able to append entries and request
 * one more model turn, after which the boundary fires again.
 *
 * The evaluator repeats the agent's last request exactly (model, thinking
 * level, tools, options) with the judge prompt appended, so the shared prefix
 * is a prompt-cache hit on every provider.
 *
 * State: `goal-state` custom entries (full snapshots, rebuilt from the active
 * branch). Directives and verdicts: `goal` custom messages (model-visible,
 * one compact block in the TUI). Settings: the "goal" key of settings.json.
 */

import type { Api, AssistantMessage, Message, Model, Usage } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Box, matchesKey, Text } from "@earendil-works/pi-tui";
import {
	CONFIG_EVENT,
	type ConfigCollector,
	type ConfigItem,
	FOOTER_EVENT,
	type FooterCollector,
	installFooter,
	projectSetting,
} from "@hitori-chan/pi-settings";
import { effectiveThinking, findModel, loadConfig, saveConfig } from "./config.ts";
import {
	addUsage,
	carriesCondition,
	checkinPrompt,
	clearedPrompt,
	DEFAULT_CONFIG,
	errorText,
	evaluationsText,
	findSnapshots,
	formatDuration,
	formatTokens,
	type GoalConfig,
	type GoalState,
	type JudgeUsage,
	judgePrompt,
	MESSAGE_TYPE,
	oneLine,
	parseCommand,
	parseVerdict,
	progressLine,
	reminderPrompt,
	type RunningTask,
	STATE_TYPE,
	startPrompt,
	statusText,
	THINKING_LEVELS,
	type Thinking,
	USAGE,
	usageText,
	type Verdict,
	verdictLabel,
	verdictPrompt,
} from "./core.ts";

const JUDGE_TIMEOUT_MS = 180_000;
const JUDGE_ATTEMPTS = 2;
/** Room for the judge prompt (condition included) on top of the replayed context. */
const JUDGE_PROMPT_TOKENS = 2048;
/** Check-ins between prompts; each waits twice as long as the one before. */
const MAX_CHECKINS = 3;
/** While background tasks run, judge at most this often, and only after tool use. */
const TASK_JUDGE_INTERVAL_MS = 10 * 60_000;
/** The footer's elapsed time: seconds in the first minute, then minutes. */
const STATUS_REFRESH_MS = 30_000;

interface Details {
	kind: "start" | "resume" | "verdict" | "cleared" | "checkin" | "reminder";
	condition: string;
	verdict?: Verdict;
	reason?: string;
	evaluation?: number;
	elapsedMs?: number;
	model?: string;
	ms?: number;
	/** Check-ins, and verdicts given while background tasks ran: how many. */
	tasks?: number;
}

type Judgment =
	| { ok: true; verdict: Verdict; reason: string; ms: number; usage: JudgeUsage }
	| { ok: false; aborted: boolean; error: string; usage: JudgeUsage };

/** What a request cost, as the session footer counts it. */
function usageOf(u: Usage | undefined): JudgeUsage {
	return {
		input: (u?.input ?? 0) + (u?.cacheWrite ?? 0),
		output: u?.output ?? 0,
		cacheRead: u?.cacheRead ?? 0,
		cost: u?.cost?.total ?? 0,
	};
}

export default function (pi: ExtensionAPI) {
	/** The active goal, or null. */
	let goal: GoalState | null = null;
	/** Newest achieved/failed goal on this branch (for `/goal` with none active). */
	let lastFinished: GoalState | null = null;
	/** Why the loop is held (stall, error, evaluator failure); the user's next prompt releases it. */
	let held: string | undefined;
	/** A new hold to announce once the run settles (after its verdict is on screen). */
	let announceHold = false;
	/** The running turn was started by our continuation (not by the user or /goal). */
	let fromGoal = false;
	let toolCalls = 0;
	let stalls = 0;
	/** Tool use since the last judgment, and when that was: paces judging while tasks run. */
	let worked = false;
	let lastJudgedAt = 0;
	/** Evaluator model id while a judgment runs (pi's own loader is gone by then). */
	let judging: string | undefined;
	const warned = new Set<string>();
	/** Running background tasks, from the tasks extension. */
	let tasks: RunningTask[] = [];
	/** Check-ins sent since the user's last prompt, and the next one's timer. */
	let checkins = 0;
	let checkinTimer: NodeJS.Timeout | undefined;
	let statusTimer: NodeJS.Timeout | undefined;
	let config: GoalConfig = { ...DEFAULT_CONFIG };
	/** The session's context, for actions that come from elsewhere (`/tasks`, `/config`, timers). */
	let session: ExtensionContext | undefined;

	function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" = "info") {
		if (ctx.hasUI) ctx.ui.notify(text, level);
	}

	const sessionThinking = () => pi.getThinkingLevel() as Thinking;

	/** `◎ /goal active (2m)` at the footer's right end; `/goal` shows the rest. */
	function showStatus(ctx: ExtensionContext) {
		if (!goal) {
			clearTimeout(statusTimer);
			statusTimer = undefined;
			if (ctx.hasUI) ctx.ui.setStatus("goal", undefined);
			return;
		}
		if (!ctx.hasUI) return;
		const state = held ? "held" : judging ? "judging" : tasks.length ? "waiting" : "active";
		const text = statusText(state, Date.now() - goal.startedAt, tasks.length);
		ctx.ui.setStatus("goal", ctx.ui.theme.fg(held ? "warning" : "accent", text));
		if (!statusTimer) {
			const delay = Date.now() - goal.startedAt < 60_000 ? 1000 : STATUS_REFRESH_MS;
			statusTimer = setTimeout(() => {
				statusTimer = undefined;
				if (session) showStatus(session);
			}, delay);
			statusTimer.unref?.();
		}
	}

	/** Adopt a snapshot as the in-memory state. */
	function adopt(next: GoalState) {
		if (next.status === "active") goal = next;
		else {
			goal = null;
			held = undefined;
			if (next.status !== "cleared") lastFinished = next;
		}
	}

	function save(next: GoalState, ctx: ExtensionContext) {
		adopt(next);
		pi.appendEntry(STATE_TYPE, next);
		showStatus(ctx);
	}

	/** A new iteration not started by our continuation. */
	function freshIteration() {
		checkins = 0;
		fromGoal = false;
		toolCalls = 0;
		stalls = 0;
	}

	/** The user takes over: release a hold into a fresh window. */
	function release(ctx: ExtensionContext) {
		freshIteration();
		if (held && goal) goal = { ...goal, startedAt: Date.now(), evaluations: 0, judge: undefined };
		held = undefined;
		showStatus(ctx);
	}

	function restore(ctx: ExtensionContext, announce: boolean) {
		session = ctx;
		if (announce) {
			const loaded = loadConfig(ctx);
			config = loaded.config;
			if (loaded.warning) notify(ctx, `goal: ${loaded.warning}`, "warning");
		}
		const snaps = findSnapshots(ctx.sessionManager.getBranch());
		// The condition carries over, counters restart, nothing auto-runs.
		goal = snaps.current && { ...snaps.current, startedAt: Date.now(), evaluations: 0, judge: undefined };
		lastFinished = snaps.lastFinished;
		held = undefined;
		judging = undefined;
		lastJudgedAt = 0;
		clearTimeout(checkinTimer);
		freshIteration();
		if (goal && announce) {
			notify(
				ctx,
				`◎ Goal restored: ${oneLine(goal.condition, 100)}\nIt is evaluated after your next prompt, or run /goal resume.`,
			);
		}
		showStatus(ctx);
	}

	function armCheckin(ctx: ExtensionContext) {
		clearTimeout(checkinTimer);
		if (checkins >= MAX_CHECKINS || config.checkinMinutes === 0) return;
		// Node fires a longer timeout at once.
		const delay = Math.min(config.checkinMinutes * 60_000 * 2 ** checkins, 2 ** 31 - 1);
		checkinTimer = setTimeout(() => {
			if (!goal || held || !tasks.length || !ctx.isIdle()) return;
			checkins++;
			pi.sendMessage(
				{
					customType: MESSAGE_TYPE,
					content: checkinPrompt(goal.condition, tasks, Date.now(), checkins === MAX_CHECKINS),
					display: true,
					details: { kind: "checkin", condition: goal.condition, tasks: tasks.length } satisfies Details,
				},
				{ triggerTurn: true },
			);
		}, delay);
		checkinTimer.unref?.();
	}

	/** Send a directive: start a turn when idle, steer it into the running one otherwise. */
	async function direct(ctx: ExtensionCommandContext, g: GoalState, kind: "start" | "resume") {
		freshIteration();
		const idle = ctx.isIdle();
		// A turn the directive starts is goal-driven and counts toward the stall limit; one it is steered into is the user's.
		fromGoal = idle;
		const details: Details = { kind, condition: g.condition };
		pi.sendMessage(
			{
				customType: MESSAGE_TYPE,
				content: startPrompt(g.condition, kind === "resume" ? g.last : undefined),
				display: true,
				details,
			},
			idle ? { triggerTurn: true } : { deliverAs: "steer" },
		);
		if (idle && !ctx.hasUI) await finishHeadless(ctx, g.id);
	}

	/**
	 * Print/JSON mode exits when the command returns, so wait for the loop to
	 * settle. Text print mode only echoes a final assistant message — the last
	 * message is our verdict — so print the outcome, on stderr: pi keeps stdout
	 * for its own output in these modes.
	 */
	async function finishHeadless(ctx: ExtensionCommandContext, id: string) {
		await ctx.waitForIdle();
		if (ctx.mode !== "print") return;
		const g = goal?.id === id ? goal : lastFinished?.id === id ? lastFinished : null;
		if (!g) return;
		const head =
			g.status === "achieved"
				? "✓ Goal achieved"
				: g.status === "failed"
					? "✗ Goal impossible"
					: held
						? "◎ Goal held"
						: "◎ Goal interrupted";
		const why = g.status === "active" && held ? held : g.last?.reason;
		const took = formatDuration((g.endedAt ?? Date.now()) - g.startedAt);
		process.stderr.write(`${head} after ${evaluationsText(g.evaluations)}, ${took}${why ? `: ${why}` : ""}\n`);
	}

	/** An evaluator request in the session's totals: pi's footer cost, session stats and `/session` count it. */
	function recordUsage(reply: AssistantMessage) {
		const u = reply.usage;
		if (!u || !(u.input + u.output + u.cacheRead + u.cacheWrite > 0 || u.cost?.total > 0)) return;
		pi.appendUsage({
			kind: "goal",
			provider: reply.provider,
			model: reply.responseModel ?? reply.model,
			usage: u,
			note: "evaluator",
		});
	}

	/** The evaluator's reply could need this much: a short verdict, or reasoning too. */
	function replyTokens(model: Model<Api>): number {
		const wanted = effectiveThinking(model, config.thinking, sessionThinking()) === "off" ? 2048 : 16384;
		return model.maxTokens > 0 ? Math.min(wanted, model.maxTokens) : wanted;
	}

	/** Tokens the agent and its subagents used in a window, like pi's footer: ↑input ↓output. */
	function spend(ctx: ExtensionContext, from: number, to: number): string {
		let u: JudgeUsage = { input: 0, output: 0, cacheRead: 0, cost: 0 };
		for (const e of ctx.sessionManager.getBranch()) {
			const at = e.type === "message" ? e.message.timestamp : Date.parse(e.timestamp);
			if (at < from || at > to) continue;
			if (e.type === "message" && (e.message.role === "assistant" || e.message.role === "toolResult"))
				u = addUsage(u, usageOf(e.message.usage));
			// Usage that extensions record, such as subagents'; the evaluator's own is shown apart.
			else if (e.type === "usage" && e.kind !== "goal") u = addUsage(u, usageOf(e.usage));
			else if (e.type === "compaction" || e.type === "branch_summary") u = addUsage(u, usageOf(e.usage));
		}
		return `${usageText(u)} tokens`;
	}

	/** The configured evaluator if it fits the current context, else the session model. */
	function judgeModel(ctx: ExtensionContext): Model<Api> | undefined {
		if (!config.model) return ctx.model;
		const model = findModel(ctx, config.model);
		const tokens = ctx.getContextUsage()?.tokens ?? 0;
		let problem: string | undefined;
		if (!model) problem = "was not found";
		else if (
			model.contextWindow > 0 &&
			tokens + JUDGE_PROMPT_TOKENS + replyTokens(model) > model.contextWindow
		)
			problem = "has too small a context window for this conversation";
		if (!problem) return model;
		if (!warned.has(config.model + problem)) {
			warned.add(config.model + problem);
			notify(
				ctx,
				`Goal evaluator ${config.model} ${problem}; judging with the session model.`,
				"warning",
			);
		}
		return ctx.model;
	}

	/**
	 * Replay the worker's exact context plus the judge prompt. The request
	 * matches the agent's own (thinking level, tools, tool choice and output
	 * limit left to the provider, session id) because on Anthropic and OpenAI a
	 * different `tool_choice` or thinking setting invalidates the cached prefix.
	 * A reply without a verdict (a tool call, say) is retried with tools off.
	 * Never throws.
	 */
	async function judge(
		ctx: ExtensionContext,
		model: Model<Api>,
		g: GoalState,
		messages: Message[],
		signal: AbortSignal,
	): Promise<Judgment> {
		const started = Date.now();
		const prompt = judgePrompt(g.condition, progressLine(g, started));
		const context = {
			messages: [...messages, { role: "user" as const, content: prompt, timestamp: started }],
		};
		const thinking = effectiveThinking(model, config.thinking, sessionThinking());
		const settings = pi.getSettings();
		const options = {
			reasoning: thinking === "off" ? undefined : thinking,
			sessionId: ctx.sessionManager.getSessionId(),
			transport: settings.transport,
			thinkingBudgets: settings.thinkingBudgets,
			// A side request: it must not take over the session's server-side thread.
			disableContinuation: true,
		};
		let toolsOff = false;
		let usage: JudgeUsage = { input: 0, output: 0 };
		let error = "no attempt";
		for (let attempt = 0; attempt < JUDGE_ATTEMPTS; attempt++) {
			const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
			try {
				const reply = await ctx.modelRegistry
					.streamSimple(model, context, {
						...options,
						...(toolsOff ? { toolChoice: "none" as const } : {}),
						signal: AbortSignal.any([signal, timeout]),
					})
					.result();
				recordUsage(reply);
				if (signal.aborted) return { ok: false, aborted: true, error: "aborted", usage };
				usage = addUsage(usage, usageOf(reply.usage));
				if (reply.stopReason === "error" || reply.stopReason === "aborted") {
					error = timeout.aborted
						? `timed out after ${JUDGE_TIMEOUT_MS / 1000}s`
						: errorText(reply.errorMessage ?? reply.stopReason);
					continue;
				}
				const text = reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
				const parsed = parseVerdict(text);
				if (parsed) return { ok: true, ...parsed, ms: Date.now() - started, usage };
				error = text.trim()
					? `unreadable reply "${oneLine(text, 80)}"`
					: reply.stopReason === "toolUse"
						? "it called a tool instead of replying"
						: `empty reply (${reply.stopReason})`;
				toolsOff = true;
			} catch (err) {
				if (signal.aborted) return { ok: false, aborted: true, error: "aborted", usage };
				error = err instanceof Error ? err.message : String(err);
			}
		}
		return { ok: false, aborted: false, error, usage };
	}

	/** The provider's error for the newest assistant message, when it failed. */
	function lastError(ctx: ExtensionContext): string | undefined {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e.type !== "message" || e.message.role !== "assistant") continue;
			const m = e.message;
			return m.stopReason === "error" && m.errorMessage ? errorText(m.errorMessage) : undefined;
		}
		return undefined;
	}

	// -------------------------------------------------------------------------
	// Lifecycle
	// -------------------------------------------------------------------------

	pi.on("session_start", (_event, ctx) => {
		installFooter(pi, ctx);
		restore(ctx, true);
	});
	pi.events.on(FOOTER_EVENT, (collect) => (collect as FooterCollector)({ right: ["goal"] }));
	pi.on("session_shutdown", () => {
		// Other extensions' shutdown handlers still run after this one (tasks
		// broadcasts that nothing runs): with no session, nothing restarts a timer
		// on the stale context.
		session = undefined;
		clearTimeout(checkinTimer);
		clearTimeout(statusTimer);
		statusTimer = undefined;
		tasks = [];
	});
	pi.events.on("tasks:running", (list) => {
		tasks = Array.isArray(list) ? list : [];
		if (!tasks.length) clearTimeout(checkinTimer);
		if (session && goal) showStatus(session);
	});
	// Any run means the wait is not idle: the next deferral re-arms the check-in.
	pi.on("agent_start", () => clearTimeout(checkinTimer));
	pi.on("session_tree", (_event, ctx) => restore(ctx, false));

	// Compaction can summarize away every message that carried the condition
	// (before the first verdict, only the directive does): restate it.
	pi.on("session_compact", (_event, ctx) => {
		const g = goal;
		if (!g) return;
		const kept = ctx.sessionManager
			.buildContextEntries()
			.some((e) => e.type === "custom_message" && carriesCondition(e.content, g.condition));
		if (kept) return;
		pi.sendMessage(
			{
				customType: MESSAGE_TYPE,
				content: reminderPrompt(g.condition),
				display: true,
				details: { kind: "reminder", condition: g.condition } satisfies Details,
			},
			ctx.isIdle() ? { triggerTurn: false } : { deliverAs: "steer" },
		);
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "user") release(ctx);
	});

	pi.on("turn_end", (event, ctx) => {
		toolCalls += event.toolResults.length;
		if (event.toolResults.length) worked = true;
		showStatus(ctx);
	});

	pi.on("agent_settled", (event, ctx) => {
		if (announceHold && held)
			notify(ctx, `Goal held: ${held}. Send a prompt or run /goal resume to continue.`, "warning");
		else if (event.aborted && goal)
			notify(
				ctx,
				"Goal loop interrupted. The goal stays active: it is evaluated after your next prompt, or run /goal resume.",
			);
		announceHold = false;
		showStatus(ctx);
	});

	// -------------------------------------------------------------------------
	// The loop
	// -------------------------------------------------------------------------

	pi.on("agent_before_settle", async (event, ctx) => {
		const g = goal;
		if (!g || held || event.outcome === "aborted") return;

		const hold = (reason: string, entries = event.entries) => {
			held = reason;
			announceHold = true; // at agent_settled, after the verdict is committed
			showStatus(ctx);
			return { entries };
		};
		// pi has already retried; keep the goal so a crashed server doesn't lose it.
		if (event.outcome === "error") {
			const why = lastError(ctx);
			return hold(why ? `the model request failed (${why})` : "the last model request failed");
		}
		// Queued user input runs next anyway; judge at the following settle.
		if (event.context.pendingMessages.length > 0) return;
		// Background tasks wake the agent with their reports. While they run, judge
		// at most every 10 minutes, after tool use, so a long-lived task (a dev
		// server) can't keep a finished goal open; "not met" then starts no turn.
		const background = tasks.length;
		if (background && (!worked || Date.now() - lastJudgedAt < TASK_JUDGE_INTERVAL_MS))
			return void armCheckin(ctx);

		const model = judgeModel(ctx);
		if (!model) return hold("no evaluator model");

		// The worker's run has ended, so ctx.signal is gone; Esc still reaches pi (which
		// then suppresses our continuation), so watch for it to cancel the judge too.
		const controller = new AbortController();
		ctx.signal?.addEventListener("abort", () => controller.abort(), { once: true });
		const unwatch =
			ctx.mode === "tui"
				? ctx.ui.onTerminalInput((data) => {
						if (matchesKey(data, "escape")) controller.abort();
						return undefined;
					})
				: undefined;
		judging = model.id;
		showStatus(ctx);
		let result: Judgment;
		try {
			result = await judge(ctx, model, g, event.context.llmMessages, controller.signal);
		} finally {
			unwatch?.();
			judging = undefined;
			showStatus(ctx);
		}

		// Cleared or replaced meanwhile: that command owns the state now.
		const current: GoalState | null = goal;
		if (!current || current.id !== g.id) return;
		worked = false;
		lastJudgedAt = Date.now();
		if (!result.ok) {
			goal = { ...current, judge: addUsage(current.judge, result.usage) };
			return result.aborted ? undefined : hold(`evaluator failed (${result.error})`);
		}

		const now = Date.now();
		const next: GoalState = {
			...current,
			status:
				result.verdict === "met"
					? "achieved"
					: result.verdict === "impossible"
						? "failed"
						: "active",
			evaluations: current.evaluations + 1,
			judge: addUsage(current.judge, result.usage),
			last: {
				verdict: result.verdict,
				reason: result.reason,
				at: now,
				model: `${model.provider}/${model.id}`,
				ms: result.ms,
			},
			...(result.verdict === "not_met" ? {} : { endedAt: now }),
		};
		const details: Details = {
			kind: "verdict",
			condition: next.condition,
			verdict: result.verdict,
			reason: result.reason,
			evaluation: next.evaluations,
			elapsedMs: now - next.startedAt,
			model: next.last?.model,
			ms: result.ms,
			...(background ? { tasks: background } : {}),
		};
		const entries = [
			...event.entries,
			{ type: "custom" as const, customType: STATE_TYPE, data: next },
			{
				type: "custom_message" as const,
				customType: MESSAGE_TYPE,
				content: verdictPrompt(result.verdict, next.condition, next.evaluations, result.reason),
				display: true,
				details,
			},
		];
		stalls = fromGoal && toolCalls === 0 ? stalls + 1 : 0;
		adopt(next);
		if (result.verdict !== "not_met") {
			showStatus(ctx);
			return { entries };
		}
		if (background) {
			// The tasks' reports start the next turns.
			fromGoal = false;
			armCheckin(ctx);
			showStatus(ctx);
			return { entries };
		}
		if (config.stallTurns > 0 && stalls >= config.stallTurns)
			return hold(`${stalls} turns in a row without tool use`, entries);
		fromGoal = true;
		toolCalls = 0;
		showStatus(ctx);
		return { entries, continue: true };
	});

	// -------------------------------------------------------------------------
	// /goal
	// -------------------------------------------------------------------------

	function clear(ctx: ExtensionContext) {
		if (!goal) return notify(ctx, "No goal set.");
		const { condition } = goal;
		save({ ...goal, status: "cleared", endedAt: Date.now() }, ctx);
		// Mid-run: steer so the worker stops early. Otherwise just record it.
		pi.sendMessage(
			{
				customType: MESSAGE_TYPE,
				content: clearedPrompt(condition),
				display: true,
				details: { kind: "cleared", condition } satisfies Details,
			},
			ctx.isIdle() ? { triggerTurn: false } : { deliverAs: "steer" },
		);
		notify(ctx, `Goal cleared: ${oneLine(condition, 120)}`);
	}

	pi.registerCommand("goal", {
		description:
			"Work until a condition holds, judged by an evaluator model: /goal <condition> | clear | resume",
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "clear", label: "clear", description: "Remove the current goal" },
				{
					value: "resume",
					label: "resume",
					description: "Continue after a hold, interrupt, or restore",
				},
				{ value: "status", label: "status", description: "Show the current goal" },
			].filter((item) => !prefix.includes(" ") && item.value.startsWith(prefix));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const cmd = parseCommand(args);
			const now = Date.now();

			if (cmd.kind === "error") return notify(ctx, cmd.message, "warning");

			if (cmd.kind === "status") {
				const g = goal ?? lastFinished;
				if (!g) return notify(ctx, `No goal set. ${USAGE}`);
				const state = goal ? (held ? `held (${held})` : "active") : g.status;
				const end = g.endedAt ?? now;
				const lines = [
					`Goal ${state}: ${g.condition}`,
					`${evaluationsText(g.evaluations)} · ${formatDuration(end - g.startedAt)} · ${spend(ctx, g.startedAt, end)}`,
				];
				if (g.last) lines.push(`Last verdict: ${verdictLabel(g.last.verdict)} — ${g.last.reason}`);
				if (goal) {
					const model = judgeModel(ctx);
					const label = model ? `${model.provider}/${model.id}` : "none";
					const used = g.judge ? ` · ${usageText(g.judge)} tokens` : "";
					lines.push(
						`Evaluator: ${label} · thinking ${effectiveThinking(model, config.thinking, sessionThinking())}${used}`,
					);
				} else if (g.judge) {
					lines.push(`Evaluator: ${g.last?.model ?? "unknown"} · ${usageText(g.judge)} tokens`);
				}
				return notify(ctx, lines.join("\n"));
			}

			if (cmd.kind === "clear") return clear(ctx);

			if (cmd.kind === "resume") {
				if (!goal)
					return notify(
						ctx,
						lastFinished
							? "The last goal already finished. Set a new one with /goal <condition>."
							: "No goal set.",
					);
				release(ctx);
				if (ctx.isIdle()) return direct(ctx, goal, "resume");
				return notify(ctx, "Goal active. It is evaluated when the current run ends.");
			}

			if (goal && ctx.hasUI) {
				const replace = await ctx.ui.confirm(
					"Replace the current goal?",
					`Current: ${oneLine(goal.condition, 300)}\n\nNew: ${oneLine(cmd.condition, 300)}`,
					{ blockedKind: "question" },
				);
				if (!replace) return;
			}
			const next: GoalState = {
				v: 1,
				id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
				condition: cmd.condition,
				status: "active",
				createdAt: now,
				startedAt: now,
				evaluations: 0,
			};
			held = undefined;
			lastJudgedAt = 0;
			save(next, ctx);
			await direct(ctx, next, "start");
		},
	});

	// -------------------------------------------------------------------------
	// /config
	// -------------------------------------------------------------------------

	/** `values` with the current value in it, so cycling starts from where it is. */
	const withCurrent = (values: string[], current: string) =>
		values.includes(current) ? values : [current, ...values];

	function configItems(): ConfigItem[] {
		const ctx = session;
		const stall = config.stallTurns ? String(config.stallTurns) : "off";
		const checkin = config.checkinMinutes ? `${config.checkinMinutes}m` : "off";
		// Save first: a failed write leaves the setting as it was, and /config says why.
		const update = <K extends keyof GoalConfig>(key: K, value: GoalConfig[K] | undefined): string | void => {
			saveConfig(key, value);
			const project = projectSetting(["goal", key], ctx);
			if (project && ctx) {
				config = loadConfig(ctx).config;
				return `Saved to settings.json, but ${project} sets goal.${key} for this project, and that wins here.`;
			}
			config = { ...config, [key]: value ?? DEFAULT_CONFIG[key] };
			if (value === undefined) delete config[key];
		};
		return [
			{
				id: "model",
				label: "Evaluator model",
				description:
					"Judges the goal after each turn. The session model repeats the agent's request, so its prompt cache serves the evaluator; another model reads the whole conversation.",
				value: config.model ?? "session model",
				choices: () => {
					const models = ctx
						? ctx.scopedModels.length
							? ctx.scopedModels.map((s) => s.model)
							: ctx.modelRegistry.getAvailable()
						: [];
					return [
						{ value: "", label: "session model", description: "The agent's own model (recommended)" },
						...models.map((m) => ({
							value: `${m.provider}/${m.id}`,
							label: `${m.provider}/${m.id}`,
							description:
								[m.label, m.contextWindow ? `${formatTokens(m.contextWindow)} context` : undefined]
									.filter(Boolean)
									.join(" · ") || undefined,
						})),
					];
				},
				set: (v) => update("model", v || undefined),
			},
			{
				id: "thinking",
				label: "Evaluator thinking",
				description:
					"session repeats the agent's level, keeping the request identical for the prompt cache (on Anthropic and OpenAI a different level re-bills the whole context). off is faster on local servers.",
				value: config.thinking,
				values: ["session", ...THINKING_LEVELS],
				set: (v) => update("thinking", v as GoalConfig["thinking"]),
			},
			{
				id: "stallTurns",
				label: "Stall limit",
				description: "Goal-driven turns in a row without a tool call before the loop is held.",
				value: stall,
				values: withCurrent(["off", "2", "3", "5", "10"], stall),
				set: (v) => update("stallTurns", v === "off" ? 0 : Number(v)),
			},
			{
				id: "checkinMinutes",
				label: "Check-ins",
				description:
					"While the agent waits on background tasks, ask it to check them after this long, then twice and four times that.",
				value: checkin,
				values: withCurrent(["off", "10m", "15m", "30m", "60m"], checkin),
				set: (v) => update("checkinMinutes", v === "off" ? 0 : Number.parseInt(v, 10)),
			},
		];
	}

	pi.events.on(CONFIG_EVENT, (collect) =>
		(collect as ConfigCollector)({ id: "goal", title: "Goal", order: 10, items: configItems }),
	);

	// -------------------------------------------------------------------------
	// Rendering: a compact block per message; ctrl+o for details
	// -------------------------------------------------------------------------

	pi.registerMessageRenderer<Details>(MESSAGE_TYPE, (message, options, theme) => {
		const d = message.details;
		if (!d) return undefined;
		const dim = (t: string) => theme.fg("dim", t);
		const sub = (t: string) => `${dim("  ⎿ ")}${t}`;
		const condition = options.expanded ? d.condition : oneLine(d.condition, 160);
		const lines: string[] = [];
		if (d.kind === "verdict") {
			const title =
				d.verdict === "met"
					? theme.fg("success", theme.bold("✓ Goal achieved"))
					: d.verdict === "impossible"
						? theme.fg("error", theme.bold("✗ Goal impossible"))
						: theme.fg("accent", theme.bold("◎ Goal not met"));
			const waiting = d.tasks ? ` · waiting on ${d.tasks} task${d.tasks === 1 ? "" : "s"}` : "";
			lines.push(
				`${title}${dim(` · evaluation ${d.evaluation} · ${formatDuration(d.elapsedMs ?? 0)}${waiting}`)}`,
				sub(d.reason ?? ""),
			);
			if (options.expanded)
				lines.push(
					sub(dim("condition: ") + d.condition),
					sub(dim(`evaluator: ${d.model} · ${((d.ms ?? 0) / 1000).toFixed(1)}s`)),
				);
		} else if (d.kind === "cleared") {
			lines.push(theme.fg("muted", theme.bold("◎ Goal cleared")), sub(dim(condition)));
		} else if (d.kind === "reminder") {
			lines.push(theme.fg("accent", "◎ Goal restated after compaction"), sub(dim(condition)));
		} else if (d.kind === "checkin") {
			const n = d.tasks ?? 0;
			lines.push(
				theme.fg("accent", "◎ Goal check-in") + dim(` · ${n} background task${n === 1 ? "" : "s"} running`),
				sub(dim(condition)),
			);
		} else {
			const title = d.kind === "start" ? "◎ Goal set" : "◎ Goal resumed";
			lines.push(theme.fg("accent", theme.bold(title)), sub(condition));
		}
		if (!options.expanded && (d.kind === "verdict" || condition !== d.condition))
			lines.push(dim("    ") + options.keyHint("app.tools.expand", "for details"));
		const box = new Box(options.outputPad, 1, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(lines.join("\n"), 0, 0));
		return box;
	});
}
