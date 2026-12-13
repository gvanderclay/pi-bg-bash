// Regular expressions may backtrack without ever yielding to the event loop.
// Keep both parsing and matching off Pi's thread. A fresh worker is disposable
// even if the engine is stuck in one test. Only data crosses the boundary.
import { Worker } from "node:worker_threads";

const PARALLEL = 4;
const START_MS = 5000;
export const FILTER_MS = 250;
const SOURCE: string = String.raw`
const { parentPort, workerData: { source, text } } = require("node:worker_threads");
try {
	const filter = new RegExp(source);
	const lines = text === "" ? [] : text.split("\n");
	const kept = lines.filter(line => filter.test(line));
	parentPort.postMessage({ text: kept.join("\n"), matched: kept.length, total: lines.length });
} catch {
	parentPort.postMessage(null);
}
`;

type Matches = { text: string; matched: number; total: number };
export type Filtered = { text: string; note?: string };
let active = 0;
const pending = new Set<() => void>();

/** Transfer the slot only after the previous thread actually stopped. */
function release(): void {
	const next = pending.values().next().value;
	if (!next) {
		active--;
		return;
	}
	pending.delete(next);
	next();
}

function acquire(signal?: AbortSignal): Promise<void> {
	if (active < PARALLEL) {
		active++;
		return Promise.resolve();
	}
	const gate = Promise.withResolvers<void>();
	const ready = (): void => {
		signal?.removeEventListener("abort", abort);
		gate.resolve();
	};
	const abort = (): void => {
		pending.delete(ready);
		gate.reject(new Error("Output filter aborted."));
	};
	pending.add(ready);
	signal?.addEventListener("abort", abort, { once: true });
	return gate.promise;
}

async function execute(worker: Worker, signal?: AbortSignal): Promise<Filtered> {
	const result = Promise.withResolvers<Filtered>();
	const abort = (): void => result.reject(new Error("Output filter aborted."));
	let timer = setTimeout(() => result.reject(new Error("Output filter worker failed to start.")), START_MS);
	const started = (): void => {
		clearTimeout(timer);
		timer = setTimeout(() => result.reject(new Error(`Output filter timed out after ${FILTER_MS} ms.`)), FILTER_MS);
	};
	worker.once("online", started);
	worker.once("error", result.reject);
	worker.once("exit", () => result.reject(new Error("Output filter worker exited without a result.")));
	worker.once("message", (message: Matches | null) => {
		if (!message) {
			result.reject(new Error("filter is not a valid regular expression."));
			return;
		}
		const { text, matched, total } = message;
		result.resolve({ text, note: total ? `[filter: ${matched} of ${total} lines matched]` : undefined });
	});
	signal?.addEventListener("abort", abort, { once: true });
	try {
		return await result.promise;
	} finally {
		signal?.removeEventListener("abort", abort);
		worker.off("online", started);
		clearTimeout(timer);
		await worker.terminate();
	}
}

export async function filterLines(text: string, source: string, signal?: AbortSignal): Promise<Filtered> {
	signal?.throwIfAborted();
	await acquire(signal);
	try {
		signal?.throwIfAborted();
		const worker = new Worker(SOURCE, {
			eval: true,
			execArgv: [],
			workerData: { source, text },
			resourceLimits: { maxOldGenerationSizeMb: 32 },
		});
		return await execute(worker, signal);
	} finally {
		release();
	}
}
