/** Goal settings: the "goal" key of pi's settings.json, read at session start. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readSection, setSetting } from "@hitori-chan/pi-settings";
import { DEFAULT_CONFIG, type GoalConfig, parseConfig, type Thinking } from "./core.ts";

/** `warning`: an unreadable file, keys that are unknown or invalid, or a leftover goal.json. */
export function loadConfig(ctx: ExtensionContext): { config: GoalConfig; warning?: string } {
	const { value, error } = readSection("goal", ctx);
	const { ignored, ...config } = parseConfig(value);
	const warnings: string[] = error ? [error] : [];
	if (ignored) warnings.push(`settings.json "goal": ignored ${ignored.join(", ")}`);
	const legacy = join(getAgentDir(), "goal.json");
	if (existsSync(legacy)) warnings.push(`${legacy} is no longer read; its keys go under "goal" in settings.json`);
	return { config, warning: warnings.length ? warnings.join("\n") : undefined };
}

/** Save one key; a default value is removed instead, keeping settings.json short. */
export function saveConfig<K extends keyof GoalConfig>(key: K, value: GoalConfig[K] | undefined): void {
	const isDefault = value === undefined || (DEFAULT_CONFIG as Partial<GoalConfig>)[key] === value;
	setSetting("goal", key, isDefault ? undefined : value);
}

export function findModel(ctx: ExtensionContext, ref: string | undefined): Model<Api> | undefined {
	if (!ref) return undefined;
	const slash = ref.indexOf("/");
	return ctx.modelRegistry.find(ref.slice(0, slash), ref.slice(slash + 1));
}

/** The evaluator's effort: the configured level (or the session's), clamped to what `model` supports. */
export function effectiveThinking(
	model: Model<Api> | undefined,
	thinking: GoalConfig["thinking"],
	session: Thinking,
): Thinking {
	const level = thinking === "session" ? session : thinking;
	return model ? (clampThinkingLevel(model, level) as Thinking) : level;
}
