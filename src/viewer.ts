// A width-aware live log. Searching and scrolling suspend follow until End.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Input, matchesKey, type TUI, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type Hit, LogBrowser, searchLog } from "./log-browser.ts";
import { joinLines, statusLine } from "./notify.ts";
import type { Task } from "./registry.ts";
import { sanitize } from "./sanitize.ts";
import { taskActivity } from "./visibility.ts";

const COMMAND_ROWS = 4;
const CHROME = 5;
const REFRESH_MS = 1000;
const SEARCH_LIMIT = 256;

function commandRows(command: string, width: number): string[] {
	const rows = wrapTextWithAnsi(joinLines(sanitize(command)), width);
	if (rows.length <= COMMAND_ROWS) return rows;
	return [
		...rows.slice(0, COMMAND_ROWS - 1),
		`${truncateToWidth(rows[COMMAND_ROWS - 1], Math.max(0, width - 1), "")}…`,
	];
}

class Search {
	private readonly input = new Input({ prompt: "/ " });
	private readonly task: Task;
	private readonly tui: TUI;
	private readonly browser: LogBrowser;
	private running?: AbortController;
	private query = "";
	private hit?: Hit;
	private status = "";
	editing = false;

	constructor(task: Task, tui: TUI, browser: LogBrowser) {
		this.task = task;
		this.tui = tui;
		this.browser = browser;
	}

	cancel(): void {
		this.running?.abort();
		this.running = undefined;
		this.input.focused = false;
		this.editing = false;
		this.status = "";
	}

	private find(older: boolean): void {
		this.cancel();
		const controller = new AbortController();
		this.running = controller;
		this.status = `Searching for “${this.query}” • esc cancel`;
		const from = older ? this.hit : undefined;
		void searchLog(this.task, this.query, controller.signal, from)
			.then((hit) => {
				if (controller.signal.aborted) return;
				this.running = undefined;
				this.hit = hit;
				if (hit) {
					this.browser.show(hit);
					this.status = `“${this.query}” • n older • end follow • esc back`;
				} else {
					this.status = `No ${from ? "earlier " : ""}match for “${this.query}” • / search • esc back`;
				}
				this.tui.requestRender();
			})
			.catch(() => {
				if (controller.signal.aborted) return;
				this.running = undefined;
				this.status = "Search failed • / retry • esc back";
				this.tui.requestRender();
			});
	}

	private edit(data: string): void {
		if (matchesKey(data, "escape")) this.cancel();
		else if (matchesKey(data, "enter")) {
			const query = sanitize(this.input.getValue()).replaceAll("\n", " ");
			if (query.length > SEARCH_LIMIT) {
				this.cancel();
				this.status = `Search too long • / retry with up to ${SEARCH_LIMIT} characters`;
				return;
			}
			this.query = query;
			if (this.query) this.find(false);
			else this.cancel();
		} else this.input.handleInput(data);
	}

	handle(data: string): boolean {
		if (this.editing) this.edit(data);
		else if (matchesKey(data, "/")) {
			this.cancel();
			this.editing = true;
			this.input.setValue("");
			this.input.focused = true;
		} else if (this.running && matchesKey(data, "escape")) this.cancel();
		else if (this.query && matchesKey(data, "n")) this.find(true);
		else return false;
		return true;
	}

	footer(width: number, where: string): string {
		if (this.editing) return this.input.render(width)[0] ?? "/ ";
		return this.status || `${where} • / search • ↑↓ pgup pgdn home end • esc back`;
	}
}

function direction(data: string, height: number): number {
	if (matchesKey(data, "up")) return -1;
	if (matchesKey(data, "down")) return 1;
	if (matchesKey(data, "pageUp")) return -height;
	if (matchesKey(data, "pageDown")) return height;
	return 0;
}

export function outputView(task: Task, tui: TUI, theme: Theme, done: () => void): Component & { dispose(): void } {
	const browser = new LogBrowser(task);
	const search = new Search(task, tui, browser);
	let activity = taskActivity(task);
	let height = 1;
	const timer = setInterval(() => {
		browser.refresh();
		activity = taskActivity(task);
		tui.requestRender();
	}, REFRESH_MS);
	const dispose = (): void => {
		clearInterval(timer);
		search.cancel();
	};
	return {
		capturesViewportInput: true,
		dispose,
		invalidate(): void {},
		render(width: number): string[] {
			const command = commandRows(task.command, width);
			height = Math.max(3, tui.terminal.rows - CHROME - command.length - 2);
			const { rows, where, match } = browser.screen(width, height);
			const border = theme.fg("accent", "─".repeat(width));
			return [
				border,
				truncateToWidth(theme.fg("accent", theme.bold(statusLine(task))), width),
				truncateToWidth(theme.fg("dim", activity), width),
				...command.map((row) => theme.fg("muted", row)),
				...rows.map((row, i) => (i === match ? theme.fg("accent", theme.bold(row)) : row)),
				truncateToWidth(theme.fg("dim", search.footer(width, where)), width),
				border,
			];
		},
		handleInput(data: string): void {
			if (!search.handle(data)) {
				if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "q")) {
					dispose();
					done();
					return;
				}
				const amount = direction(data, height);
				if (amount || matchesKey(data, "home") || matchesKey(data, "end")) {
					search.cancel();
					if (amount) browser.move(amount);
					else browser.edge(matchesKey(data, "end"));
				}
			}
			tui.requestRender();
		},
	};
}
