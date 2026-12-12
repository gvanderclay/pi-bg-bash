// Import only from the behaviour tier. Node runs each test file in its own process.
import { after, afterEach, beforeEach } from "node:test";
import { cleanup, type FakeProcesses, fakeClock, fakeProcesses, resetRegistry, restoreProcesses } from "./harness.ts";

export let clock: ReturnType<typeof fakeClock>;
export let procs: FakeProcesses;

beforeEach(() => {
	procs = fakeProcesses();
	clock = fakeClock();
});

afterEach(() => {
	clock.restore();
	resetRegistry();
	restoreProcesses();
});

after(cleanup);
