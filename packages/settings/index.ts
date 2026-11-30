/**
 * @hitori-chan/pi-settings — shared by the @hitori-chan pi packages, which
 * depend on it. A plain library, not a pi package. Each package gets its own
 * copy (pi loads packages with separate module roots), so nothing here holds
 * state; packages meet over `pi.events` and the settings files.
 *
 * - Config lives in pi's own `settings.json`, each extension under its own key
 *   (`goal`, `tasks`). pi keeps unknown keys and merges project settings over
 *   global ones, so `pi.getSettings()` reads them. pi loads the files at start
 *   and on `/reload` only, so a writer keeps its own copy current.
 * - `/config` collects its sections from every extension over `pi.events`,
 *   and the footer (footer.ts) its parts.
 */

import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

export const settingsPath = () => join(getAgentDir(), "settings.json");

function readJson(path: string): Record<string, any> {
	if (!existsSync(path)) return {};
	const text = readFileSync(path, "utf8").replace(/^﻿/, "");
	const value = text.trim() ? JSON.parse(text) : {};
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** Objects merge key by key, like pi merges project settings over global ones. */
function merge(base: Record<string, any>, over: Record<string, any>): Record<string, any> {
	const out = { ...base };
	for (const [k, v] of Object.entries(over)) out[k] = isObject(v) && isObject(out[k]) ? merge(out[k], v) : v;
	return out;
}

/**
 * `settings[section]` as on disk now: global, with a trusted project's
 * `.pi/settings.json` over it. Read from the files because pi's own copy
 * (`pi.getSettings()`) only changes on `/reload`.
 */
export function readSection(
	section: string,
	ctx?: { cwd: string; isProjectTrusted?(): boolean },
): { value?: Record<string, unknown>; error?: string } {
	const paths = [settingsPath()];
	if (ctx?.isProjectTrusted?.()) paths.push(join(ctx.cwd, CONFIG_DIR_NAME, "settings.json"));
	let value: Record<string, unknown> | undefined;
	for (const path of paths) {
		try {
			const s = readJson(path)[section];
			if (isObject(s)) value = merge(value ?? {}, s);
		} catch (err) {
			return { value, error: `${path}: ${err instanceof Error ? err.message : err}` };
		}
	}
	return { value };
}

/**
 * The trusted project's `.pi/settings.json` when it sets the value at `path`
 * (`["goal", "model"]`), else undefined. Writes go to the global file, and a
 * project value wins over it, so a caller can say where the setting lives.
 */
export function projectSetting(path: string[], ctx?: { cwd: string; isProjectTrusted?(): boolean }): string | undefined {
	if (!ctx?.isProjectTrusted?.()) return undefined;
	const file = join(ctx.cwd, CONFIG_DIR_NAME, "settings.json");
	let value: unknown;
	try {
		value = readJson(file);
	} catch {
		return undefined;
	}
	for (const key of path) {
		if (!isObject(value)) return undefined;
		value = value[key];
	}
	return value === undefined ? undefined : file;
}

/** pi's lock: proper-lockfile's `<file>.lock` directory, stale after 10 s. */
function lock(path: string): () => void {
	const dir = `${path}.lock`;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; ; attempt++) {
		try {
			mkdirSync(dir);
			return () => rmdirSync(dir);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			try {
				if (Date.now() - statSync(dir).mtimeMs > 10_000) rmdirSync(dir);
			} catch {
				// released meanwhile
			}
			if (attempt >= 50) throw new Error(`${path} is locked`);
			Atomics.wait(wait, 0, 0, 20);
		}
	}
}

/**
 * Change the global `settings.json` the way pi does: under its lock, keeping
 * every other key, written in place (a symlinked file stays a symlink).
 */
export function updateSettings(mutate: (settings: Record<string, any>) => void, path = settingsPath()): void {
	mkdirSync(dirname(path), { recursive: true });
	const release = lock(path);
	try {
		const text = existsSync(path) ? readFileSync(path, "utf8").replace(/^﻿/, "") : "";
		const settings = text.trim() ? JSON.parse(text) : {};
		if (!settings || typeof settings !== "object" || Array.isArray(settings))
			throw new Error(`${path} is not a JSON object`);
		mutate(settings);
		writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
	} finally {
		release();
	}
}

/** Set (or with `undefined`, remove) `settings[section][key]`, dropping a section left empty. */
export function setSetting(section: string, key: string, value: unknown, path?: string): void {
	updateSettings((s) => {
		const obj = s[section] && typeof s[section] === "object" ? s[section] : {};
		if (value === undefined) delete obj[key];
		else obj[key] = value;
		if (Object.keys(obj).length) s[section] = obj;
		else delete s[section];
	}, path);
}

// ---------------------------------------------------------------------------
// /config
// ---------------------------------------------------------------------------

/** `pi.events` channel: `/config` emits a `(section) => void` collector; each extension adds its own. */
export const CONFIG_EVENT = "config:collect";

export interface ConfigChoice {
	value: string;
	label: string;
	description?: string;
}

export interface ConfigItem {
	id: string;
	label: string;
	description: string;
	/** Shown on the right. */
	value: string;
	/** Enter cycles through these values... */
	values?: string[];
	/** ...or opens a list to pick from. */
	choices?: () => ConfigChoice[];
	/** pi reads this setting at start and on `/reload`: `/config` reloads after a change when it is safe. */
	reload?: boolean;
	/** Apply a value; returns a note for the user, if any. */
	set(value: string): string | void;
}

export interface ConfigSection {
	id: string;
	title: string;
	/** Lower comes first. */
	order: number;
	items: () => ConfigItem[];
}

export type ConfigCollector = (section: ConfigSection) => void;

export { FOOTER_EVENT, type FooterCollector, type FooterPart, installFooter } from "./footer.ts";
