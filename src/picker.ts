// Rebuild the visible rows on each refresh. Keep both the selected task and
// the search state while the user views a log or answers a kill prompt.
import { DynamicBorder, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Input, matchesKey, SelectList, Text, type TUI } from "@earendil-works/pi-tui";
import { taskLine } from "./notify.ts";
import { type Registry, refreshedTasks, type Task } from "./registry.ts";
import { sanitize } from "./sanitize.ts";
import { type Listing, visibleTasks } from "./visibility.ts";

export type Pick = { task: Task; action: "view" | "kill" };
export type Selection = { id?: string; all: boolean; query: string };
type Styles = { accent: (text: string) => string; muted: (text: string) => string };

function selectList({ tasks }: Listing, styles: Styles, keep: string | undefined): SelectList {
	const { accent, muted } = styles;
	const items = tasks.map((task) => ({ value: task.id, label: sanitize(taskLine(task)) }));
	const list = new SelectList(items, Math.max(1, Math.min(items.length, 10)), {
		selectedPrefix: accent,
		selectedText: accent,
		description: muted,
		scrollInfo: muted,
		noMatch: muted,
	});
	const at = tasks.findIndex((task) => task.id === keep);
	list.setSelectedIndex(Math.max(0, at));
	return list;
}

function title(result: Listing, state: Selection): string {
	if (state.query) return `Background tasks · ${result.tasks.length} matching “${state.query.slice(0, 60)}”`;
	if (state.all) return `Background tasks · all ${result.tasks.length}`;
	return result.hidden ? `Background tasks · ${result.hidden} older hidden` : "Background tasks";
}

function help(state: Selection, editing: boolean): string {
	if (editing) return "Search all commands • enter apply • esc clear";
	const mode = state.all ? "recent" : "all";
	const toggle = state.query ? "clear filter" : mode;
	return `↑↓ select • enter view • x kill • a ${toggle} • / filter • q/esc close`;
}

function editFilter(input: Input, data: string, state: Selection): boolean {
	if (matchesKey(data, "escape")) {
		input.setValue("");
		state.query = "";
		return false;
	}
	if (matchesKey(data, "enter")) return false;
	input.handleInput(data);
	state.query = sanitize(input.getValue()).replaceAll("\n", " ");
	return true;
}

export function taskList(
	registry: Registry,
	state: Selection,
	tui: TUI,
	theme: Theme,
	done: (pick?: Pick) => void,
): Component & { dispose(): void } {
	const accent = (text: string): string => theme.fg("accent", text);
	const muted = (text: string): string => theme.fg("muted", text);
	const container = new Container();
	const input = new Input({ prompt: "/ " });
	input.setValue(state.query);
	let source = refreshedTasks(registry);
	let list: SelectList;
	let editing = false;
	const current = (): Task | undefined => registry.tasks.get(list?.getSelectedItem()?.value ?? "");
	const finish = (pick?: Pick): void => {
		clearInterval(timer);
		done(pick);
	};
	const build = (keep?: string): void => {
		const result = visibleTasks(source, state.all, state.query);
		list = selectList(result, { accent, muted }, keep);
		list.onCancel = (): void => finish();
		list.onSelect = (): void => {
			const task = current();
			if (task) finish({ task, action: "view" });
		};
		container.clear();
		container.addChild(new DynamicBorder(accent));
		container.addChild(new Text(accent(theme.bold(title(result, state)))));
		if (editing) container.addChild(input);
		container.addChild(list);
		container.addChild(new Text(theme.fg("dim", help(state, editing))));
		container.addChild(new DynamicBorder(accent));
	};
	const timer = setInterval(() => {
		source = refreshedTasks(registry);
		build(current()?.id);
		tui.requestRender();
	}, 1000);
	build(state.id);
	return {
		capturesViewportInput: true,
		dispose: (): void => clearInterval(timer),
		render: (width: number): readonly string[] => container.render(width),
		invalidate: (): void => container.invalidate(),
		handleInput(data: string): void {
			const task = current();
			if (editing) editing = editFilter(input, data, state);
			else if (matchesKey(data, "/")) editing = true;
			else if (matchesKey(data, "a")) {
				if (!state.query) state.all = !state.all;
				state.query = "";
				input.setValue("");
			} else if (matchesKey(data, "x") && task) finish({ task, action: "kill" });
			else if (matchesKey(data, "q")) finish();
			else {
				list.handleInput(data);
				tui.requestRender();
				return;
			}
			input.focused = editing;
			build(task?.id);
			tui.requestRender();
		},
	};
}
