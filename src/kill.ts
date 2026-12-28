// The group kill: SIGTERM the task's process group, wait about 3 s, then
// SIGKILL what is left. The wrapper leads its own group (it is spawned
// detached), so the signal reaches the command and everything it started.
// Each launch has its own group, even if it reuses an earlier numeric PID.
// It runs on `setTimeout`, above the process port, so fake time can drive it.
import { processPort } from "./port.ts";

/** How long the group gets to end after SIGTERM before SIGKILL. */
export const GRACE_MS = 3000;
/** How long to wait for the group to vanish after SIGKILL. */
const AFTER_KILL_MS = 1000;
/** How often the group is looked at while waiting. */
const STEP_MS = 100;

/** The grace period; the contract tests shorten it with `PI_BG_BASH_GRACE_MS`. */
function graceMs(): number {
	const set = Number(process.env.PI_BG_BASH_GRACE_MS);
	return Number.isFinite(set) && set > 0 ? set : GRACE_MS;
}

/** How the group ended: it was already `gone`, it `stopped` (on SIGTERM or after SIGKILL), or it is `stuck`, still there after SIGKILL. */
export type GroupKill = "gone" | "stopped" | "stuck";

/** A group belongs to a single launch. Once empty it stays empty, even if its PID is reused. */
export type ProcessGroup = {
	readonly pid: number;
	empty: boolean;
	exited?: boolean;
	foregroundExit?: () => void;
	stuck?: boolean;
	taskId?: string;
	stopping?: Promise<GroupKill>;
};

type Mode = "normal" | "immediate" | "leftovers";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function groupAlive(group: ProcessGroup): boolean {
	if (!group.empty && !processPort().groupAlive(group.pid)) group.empty = true;
	return !group.empty;
}

async function waitGone(group: ProcessGroup, ms: number): Promise<boolean> {
	for (let waited = 0; waited < ms; waited += STEP_MS) {
		await sleep(STEP_MS);
		if (!groupAlive(group)) return true;
	}
	return false;
}

/** Session shutdown, the agent, the UI and the timers join a single attempt. A stuck group can be retried. */
export function killGroup(group: ProcessGroup, mode: Mode = "normal"): Promise<GroupKill> {
	group.stopping ??= stop(group, mode)
		.then((outcome) => {
			group.stuck = outcome === "stuck";
			return outcome;
		})
		.finally(() => {
			group.stopping = undefined;
		});
	return group.stopping;
}

function signal(group: ProcessGroup, name: "SIGTERM" | "SIGKILL"): boolean {
	if (!group.empty && !processPort().signalGroup(group.pid, name)) group.empty = true;
	return !group.empty;
}

/** Linux counts the exiting wrapper until Node reaps it. Give it up to 200 ms. */
async function hasLeftovers(group: ProcessGroup): Promise<boolean> {
	for (let i = 0; i < 20 && !group.empty && processPort().pidAlive(group.pid); i++) await sleep(10);
	return groupAlive(group);
}

async function stop(group: ProcessGroup, mode: Mode): Promise<GroupKill> {
	const { pid } = group;
	if (!Number.isInteger(pid) || pid <= 1) throw new Error(`refusing to signal process group ${pid}`);
	if (group.empty) return "gone";
	if (mode === "leftovers" && !(await hasLeftovers(group))) return "gone";
	const immediate = mode === "immediate";
	if (!signal(group, immediate ? "SIGKILL" : "SIGTERM")) return "gone";
	if (!immediate) {
		if (await waitGone(group, graceMs())) return "stopped";
		if (!signal(group, "SIGKILL")) return "stopped";
	}
	return (await waitGone(group, AFTER_KILL_MS)) ? "stopped" : "stuck";
}
