/**
 * config — `/config`: one settings menu for the installed @hitori-chan pi packages.
 *
 * Each package answers `config:collect` on `pi.events` with its section
 * (see @hitori-chan/pi-settings); values are saved in pi's settings.json. Settings
 * pi itself reads (compaction) apply after a reload, which `/config` does on
 * close when no run or background task would be interrupted.
 */

import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
	getSelectListTheme,
	getSettingsListTheme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	SelectList,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { CONFIG_EVENT, type ConfigItem, type ConfigSection, settingsPath } from "@hitori-chan/pi-settings";

export default function (pi: ExtensionAPI) {
	/** Background tasks running (from the tasks extension); a reload would stop them. */
	let running = 0;
	pi.events.on("tasks:running", (list) => {
		running = Array.isArray(list) ? list.length : 0;
	});

	function collect(): ConfigSection[] {
		const sections: ConfigSection[] = [];
		pi.events.emit(CONFIG_EVENT, (s: ConfigSection) => void sections.push(s));
		return sections.sort((a, b) => a.order - b.order);
	}

	/** Every item, with an id unique across sections. */
	function entries(): { id: string; section: ConfigSection; item: ConfigItem }[] {
		return collect().flatMap((section) =>
			section.items().map((item) => ({ id: `${section.id}.${item.id}`, section, item })),
		);
	}

	/** A titled pick list for items with `choices`. */
	function picker(
		title: string,
		hint: (text: string) => string,
		item: ConfigItem,
		done: (value?: string) => void,
	): Component {
		const options = item.choices!();
		const list = new SelectList(options, Math.min(options.length, 12), getSelectListTheme());
		const at = options.findIndex((o) => o.label === item.value || o.value === item.value);
		if (at !== -1) list.setSelectedIndex(at);
		list.onSelect = (o) => done(o.value);
		list.onCancel = () => done();
		const box = new Container();
		box.addChild(new Text(title, 0, 0));
		box.addChild(new Spacer(1));
		box.addChild(list);
		box.addChild(new Spacer(1));
		box.addChild(new Text(hint("enter to select · esc to go back"), 0, 0));
		return {
			render: (width) => box.render(width),
			invalidate: () => box.invalidate(),
			handleInput: (data) => list.handleInput(data),
		};
	}

	async function apply(ctx: ExtensionCommandContext, reload: boolean, notes: string[]) {
		const say = (text: string, level: "info" | "warning" = "info") => ctx.ui.notify(text, level);
		if (notes.length) say(notes.join("\n"), "warning");
		if (!reload) return;
		if (ctx.isIdle() && running === 0) {
			say("Reloading so pi reads the new compaction settings.");
			await ctx.reload();
			return;
		}
		say(
			`Compaction changes are saved; pi uses them after /reload${running ? ` (it stops the ${running} running background task${running === 1 ? "" : "s"})` : ""}.`,
		);
	}

	pi.registerCommand("config", {
		description: "Settings for goal, background tasks and auto-compact, whichever are installed (saved in settings.json)",
		handler: async (_args, ctx) => {
			const all = entries();
			if (!all.length) return ctx.ui.notify("Nothing to configure: install @hitori-chan/pi-goal, pi-tasks or pi-autocompact.", "info");
			if (ctx.mode !== "tui") {
				const lines = all.map(({ section, item }) => `${section.title} · ${item.label}: ${item.value}`);
				return ctx.ui.notify(lines.join("\n"), "info");
			}
			let reload = false;
			const notes: string[] = [];
			await ctx.ui.custom<void>((tui, theme, _keys, done) => {
				const label = (e: (typeof all)[number]) => `${e.section.title} · ${e.item.label}`;
				const toSetting = (e: (typeof all)[number]): SettingItem => ({
					id: e.id,
					label: label(e),
					description: e.item.description,
					currentValue: e.item.value,
					values: e.item.choices ? undefined : e.item.values,
					submenu: e.item.choices
						? (_current, close) => picker(theme.fg("accent", theme.bold(label(e))), (t) => theme.fg("dim", `  ${t}`), e.item, close)
						: undefined,
				});
				const list = new SettingsList(
					all.map(toSetting),
					Math.min(all.length + 2, 16),
					getSettingsListTheme(),
					(id, value) => {
						const e = entries().find((x) => x.id === id);
						if (!e) return;
						let note: string | void;
						try {
							note = e.item.set(value);
						} catch (err) {
							note = `Could not save ${settingsPath()}: ${err instanceof Error ? err.message : err}`;
						}
						if (note) notes.push(note);
						else if (e.item.reload) reload = true;
						// Show what was stored (a pick list's label, or the old value after a rejected one).
						const fresh = entries().find((x) => x.id === id);
						if (fresh) list.updateValue(id, fresh.item.value);
						tui.requestRender();
					},
					() => done(),
					{ enableSearch: true },
				);
				const box = new Container();
				box.addChild(new DynamicBorder());
				box.addChild(new Text(theme.fg("accent", theme.bold("Config")) + theme.fg("dim", `  ${settingsPath()}`), 1, 0));
				box.addChild(new Spacer(1));
				box.addChild(list);
				box.addChild(new DynamicBorder());
				return {
					capturesViewportInput: list.capturesViewportInput,
					render: (width: number) => box.render(width),
					invalidate: () => box.invalidate(),
					handleInput: (data: string) => {
						list.handleInput(data);
						tui.requestRender();
					},
				};
			});
			await apply(ctx, reload, notes);
		},
	});
}
