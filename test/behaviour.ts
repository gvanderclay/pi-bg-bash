// Import only from the behaviour tier. Node runs each test file in its own process.
import { after, afterEach, beforeEach } from "node:test";
import { getRegistry } from "../src/registry.ts";
import {
	cleanup,
	type FakeProcesses,
	fakeClock,
	fakeProcesses,
	resetRegistry,
	restoreProcesses,
	type Session,
	session,
	start,
} from "./harness.ts";

export let clock: ReturnType<typeof fakeClock>;
export let procs: FakeProcesses;

function install() {
	procs = fakeProcesses();
	clock = fakeClock();
}

function restore() {
	resetRegistry();
	clock.restore();
	restoreProcesses();
}

beforeEach(install);
afterEach(restore);
after(cleanup);

/** Isolate generated scenarios. On Node 22 an interval cleared in its own callback can keep firing. */
export function resetScenario(): void {
	restore();
	install();
}

/** A real temporary log with a fake writer. */
export async function fixture() {
	const s = session();
	const id = await start(s, "producer");
	return { s, task: getRegistry().tasks.get(id)!, proc: procs.of(id) };
}

export const seqLines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
export const seq = (from: number, to: number) => `${seqLines(from, to).join("\n")}\n`;
export const out = (s: Session, params: object) => s.toolCall("bash_output", params);

/** Return once the poller has reported the exit. Compression may still be running. */
export async function finished(s: Session, output: string | Buffer, code = 0): Promise<string> {
	const id = await start(s, "job");
	procs.of(id).write(output);
	procs.of(id).exit(code);
	await clock.until(() => s.sent.some(({ message }) => (message.details as { id?: string })?.id === id));
	return id;
}
