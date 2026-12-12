// Simulate the host and Pi events used in the observation and recovery tests.
import assert from "node:assert/strict";
import { afterEach, beforeEach } from "node:test";
import { HOLDS_KEY, type HoldTable } from "../src/holds.ts";
import type { Session } from "./harness.ts";

export const shared = globalThis as unknown as Record<symbol, unknown>;
beforeEach(() => {
	delete shared[HOLDS_KEY];
});
afterEach(() => {
	delete shared[HOLDS_KEY];
});

export function host(s: Session): HoldTable {
	const table: HoldTable = {
		version: 1,
		hosts: new Map([[s.id, new Map([["test-host", "live-runtime"]])]]),
		holds: new Map(),
	};
	shared[HOLDS_KEY] = table;
	return table;
}
export function ready(s: Session): boolean {
	const table = shared[HOLDS_KEY] as HoldTable;
	const holds = table.holds.get(s.id);
	assert.ok(holds && holds.size > 0, "no holds to check");
	return [...holds.values()].every((entry) => entry.ready);
}
export async function observe(
	s: Session,
	messages: object[] = s.sent.map(({ message }) => ({ role: "custom", ...message })),
) {
	assert.deepEqual(await s.emit("context_with_system", { messages }), [undefined], "observer never transforms request");
}
export async function end(s: Session, stopReason = "stop") {
	await s.emit("agent_end", { messages: [{ role: "assistant", stopReason }] });
}

export const settle = (s: Session, aborted = false) => s.emit("agent_settled", { aborted });
