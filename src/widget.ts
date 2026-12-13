// The live display belongs below the editor. Scrolled-off tool rows stay static.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { debugError } from "./debug.ts";
import { logTail, oneLine, runtimeText } from "./notify.ts";
import type { Registry, Task } from "./registry.ts";
import { sanitize } from "./sanitize.ts";

const KEY = "pi-bg-bash-tasks";
const REFRESH_MS = 1000;
const ROW_LIMIT = 4;

export type Widget = { timer?: ReturnType<typeof setTimeout>; shown: boolean };
type Row = { id: string; runtime: string; command: string; line: string };

function enabled(ctx?: ExtensionContext): ctx is ExtensionContext {
	return process.env.PI_BG_BASH_WIDGET === "1" && ctx?.mode === "tui" && ctx.hasUI;
}

function row(task: Task): Row {
	const command = oneLine(sanitize(task.command)).replaceAll("\t", " ");
	const tail = logTail(task, 5, 1024);
	const line = tail.text.replaceAll("\t", "  ").trimEnd().split("\n").at(-1)?.trim() || "(no output yet)";
	return { id: task.id, runtime: runtimeText(task), command, line };
}

/** Width-aware rendering keeps the widget at two rows per task even on resize. */
function draw(rows: Row[], total: number, width: number, theme: Theme): string[] {
	const title = "Background tasks";
	const status = `${total} running`;
	const gap = Math.max(1, width - title.length - status.length - 2);
	const lines = [` ${theme.bold(title)}${" ".repeat(gap)}${theme.fg("accent", status)}`];
	for (const entry of rows) {
		const prefix = `  ${theme.fg("accent", entry.id)}  ${theme.fg("muted", entry.runtime.padStart(7))}  `;
		lines.push(prefix + entry.command);
		const indent = " ".repeat(Math.min(visibleWidth(prefix), Math.floor(width / 3)));
		lines.push(indent + theme.fg("dim", `└ ${entry.line}`));
	}
	if (total > rows.length) lines.push(theme.fg("muted", `  +${total - rows.length} more running • /bg to view all`));
	return lines.map((line) => truncateToWidth(line, width));
}

export function stopWidget(registry: Registry): void {
	const widget = registry.widget;
	if (!widget) return;
	registry.widget = undefined;
	clearTimeout(widget.timer);
	if (!widget.shown) return;
	try {
		registry.ctx?.ui.setWidget(KEY, undefined);
	} catch (error) {
		debugError("widget-clear", error);
	}
}

/** Only a timer refreshes the widget, even during a simultaneous launch or exit burst. */
function redraw(registry: Registry, widget: Widget): void {
	if (registry.widget !== widget) return;
	widget.timer = undefined;
	try {
		const ctx = registry.ctx;
		if (registry.ending || !enabled(ctx)) {
			stopWidget(registry);
			return;
		}
		const tasks = [...registry.tasks.values()].filter((t) => t.state === "running");
		if (!tasks.length) {
			stopWidget(registry);
			return;
		}
		const rows = tasks.slice(0, ROW_LIMIT).map(row);
		ctx.ui.setWidget(
			KEY,
			(_tui, theme) => ({
				render: (width: number): string[] => draw(rows, tasks.length, width, theme),
				invalidate(): void {},
			}),
			{ placement: "belowEditor" },
		);
		widget.shown = true;
		scheduleWidget(registry);
	} catch (error) {
		debugError("widget", error);
		stopWidget(registry);
	}
}

/** Wait a second before showing, so short commands cause no flicker. */
export function scheduleWidget(registry: Registry): void {
	if (registry.ending || registry.widget?.timer) return;
	try {
		if (!enabled(registry.ctx)) return;
		registry.widget ??= { shown: false };
		const widget = registry.widget;
		widget.timer = setTimeout(() => redraw(registry, widget), REFRESH_MS);
		widget.timer.unref?.();
	} catch (error) {
		debugError("widget-schedule", error);
	}
}
