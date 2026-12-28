import type { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Container, Text } from "@earendil-works/pi-tui";

import { runtimeText, stateText } from "./notify.ts";
import type { Registry, Task } from "./registry.ts";

type RenderResult = NonNullable<ReturnType<typeof createBashToolDefinition>["renderResult"]>;
type Args = Parameters<RenderResult>;

/**
 * The row's timer line: when the task started, or how it ended and after how long. A running row
 * shows no live runtime: changing a line that has scrolled off screen makes Pi's renderer clear and
 * repaint the whole screen and scrollback, so a ticking row flickers once it is out of view.
 */
export function timerText(task: Task): string {
	if (task.state === "running") return `Running since ${new Date(task.startedAt).toLocaleTimeString()}`;
	const state = stateText(task);
	return `${state[0].toUpperCase()}${state.slice(1)} after ${runtimeText(task)}`;
}

/**
 * Pi's bash result renderer, with Pi's `Took` line replaced by the task's own timer line on a row whose
 * call started or became a background task. Pi's line would show how long the call took, which
 * for `background: true` is no time at all.
 */
export function withTaskTimer(builtin: RenderResult, current: () => Registry | undefined): RenderResult {
	return (result: Args[0], options: Args[1], theme: Args[2], context: Args[3]) => {
		const registry = current();
		if (registry === undefined) return builtin(result, options, theme, context);
		const task = [...registry.tasks.values()].find((t) => t.toolCallId === context.toolCallId);
		if (task === undefined) return builtin(result, options, theme, context);
		const state = context.state as { taskTimer?: ReturnType<typeof setInterval> };
		if (task.state === "running" && state.taskTimer === undefined) {
			let ended = false;
			const timer = setInterval(() => {
				// Node 22's mock timers keep firing an interval cleared from its own callback; the flag keeps the tests' redraw count true.
				if (ended) return;
				ended = task.state !== "running" || registry.tasks.get(task.id) !== task;
				if (!ended) return;
				clearInterval(timer);
				context.invalidate();
			}, 1000);
			timer.unref?.();
			state.taskTimer = timer;
		}
		// Pi clears the partial row's interval on the original state (core/tools/render-utils.js).
		context.state.startedAt = undefined;
		const component = builtin(result, options, theme, { ...context, durationMs: undefined }) as Container;
		component.addChild(new Text(`\n${theme.fg("muted", timerText(task))}`, 0, 0));
		return component;
	};
}
