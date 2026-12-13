// Log browsing shares raw page boundaries with bash_output. These examples
// use a fake writer and real files, including indexed compressed logs.
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { it } from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as fc from "fast-check";
import { LogBrowser, searchLog } from "../src/log-browser.ts";
import { gzipLog } from "../src/logs.ts";
import { logPage } from "../src/output.ts";
import type { Task } from "../src/registry.ts";
import { outputView } from "../src/viewer.ts";
import { clock, fixture, resetScenario, seq } from "./behaviour.ts";
import { keys } from "./harness.ts";

const line = (n: number): string => `job ${n.toString().padStart(6, "0")}`;
const lines = (first: number, count: number): string[] => Array.from({ length: count }, (_, i) => line(first + i));
const output = (n: number): string => `${lines(1, n).join("\n")}\n`;

for (const archived of [false, true]) {
	it(`scrolls a whole ${archived ? "gzip" : "plain"} log up and down without repeats at page boundaries`, async () => {
		const { task, proc } = await fixture();
		const height = 17;
		const count = 9103;
		proc.write(output(count));
		proc.exit(2);
		if (archived) await gzipLog(task);
		task.readPosition = 19;
		const browser = new LogBrowser(task);
		const check = (start: number): void => {
			const { rows } = browser.screen(80, height);
			assert.deepEqual(rows, lines(start, height));
		};
		check(count - height + 1);
		let first = count - height + 1;
		while (first > 1) {
			browser.move(-height);
			first = Math.max(1, first - height);
			check(first);
		}
		while (first < count - height + 1) {
			browser.move(height);
			first = Math.min(count - height + 1, first + height);
			check(first);
		}
		browser.edge(false);
		check(1);
		browser.edge(true);
		check(count - height + 1);
		assert.equal(task.readPosition, 19);
	});
}

it("browses older pages while a live command appends and resumes follow at End", async () => {
	const { s, task, proc } = await fixture();
	proc.write(output(6000));
	s.dialogs.keys = [
		[keys.enter],
		[
			keys.home,
			() => {
				proc.write("final partial");
			},
			keys.down,
			() => {},
			"\x1b[F",
			() => {},
			keys.escape,
		],
		[keys.escape],
	];
	await s.command("bg");
	const frames = s.dialogs.frames.map((rows) => rows.join("\n"));
	assert.ok(frames[0].includes(line(1)));
	assert.ok(frames[1].includes(line(2)));
	assert.ok(!frames[1].includes(line(1)));
	assert.match(frames[2], /final partial/);
	assert.equal(task.readPosition, 0);
});

it("forward and backward pages partition oversized UTF-8 lines and adjacent blank lines", async () => {
	const { task, proc } = await fixture();
	const raw = Buffer.from(`first\n${"界🌱".repeat(31000)}\n\n\n${"x".repeat(DEFAULT_MAX_BYTES)}\nlast`);
	proc.write(raw.subarray(0, 65533));
	proc.exit(0);
	proc.write(raw.subarray(65533));
	for (const backward of [false, true]) {
		if (backward) await gzipLog(task);
		let at = backward ? raw.length : 0;
		while (backward ? at > 0 : at < raw.length) {
			const page = backward ? logPage(task, undefined, at) : logPage(task, at);
			assert.equal(page.size, raw.length);
			assert.equal(backward ? page.next : page.start, at);
			assert.ok(page.next > page.start);
			assert.ok(Buffer.byteLength(page.text) <= DEFAULT_MAX_BYTES);
			const bytes = raw.subarray(page.start, page.next);
			assert.ok(bytes.equals(Buffer.from(page.text + (page.lf ? "\n" : ""))));
			at = backward ? page.start : page.next;
		}
	}
	assert.equal(task.readPosition, 0);
});

it("searches older sanitized lines through gzip and continues to successively earlier matches", async () => {
	const { task, proc } = await fixture();
	proc.write("test failed 1\n");
	proc.write(output(4200));
	proc.write("test \x1b[31mfailed\x1b[0m 2\n");
	proc.exit(0);
	proc.write(output(5500));
	await gzipLog(task);
	const signal = new AbortController().signal;
	const browser = new LogBrowser(task);
	browser.screen(80, 13);
	const match = await searchLog(task, "test failed", signal);
	assert.ok(match);
	browser.show(match);
	const screen = browser.screen(80, 13);
	assert.equal(screen.rows[screen.match!], "test failed 2");
	const previous = await searchLog(task, "test failed", signal, match);
	assert.ok(previous);
	browser.show(previous);
	assert.equal(browser.screen(80, 13).rows[0], "test failed 1");
	assert.equal(await searchLog(task, "test failed", signal, previous), undefined);
	assert.equal(await searchLog(task, "__PI_BG_EXIT__", signal), undefined);
	assert.equal(task.readPosition, 0);
});

it("a literal spanning the cut of an oversized line stays visible under resize", async () => {
	const { task, proc } = await fixture();
	proc.write(`head\n${"x".repeat(51)}MAGIC${"y".repeat(DEFAULT_MAX_BYTES - 3)}`);
	proc.exit(0);
	const tail = logPage(task);
	assert.ok(tail.text.startsWith("GIC"));
	const hit = await searchLog(task, "MAGIC", new AbortController().signal);
	assert.ok(hit?.following);
	const browser = new LogBrowser(task);
	browser.screen(80, 10);
	browser.show(hit);
	for (const width of [80, 35, 99]) {
		const { rows, match } = browser.screen(width, 10);
		assert.ok(rows.join("").includes("MAGIC"));
		assert.ok(rows[match!].includes("M"));
		assert.ok(rows.every((row) => visibleWidth(row) <= width));
	}
});

it("highlights the actual wrapped word and keeps the newest line on a height change", async () => {
	const { task, proc } = await fixture();
	proc.write("1\n2\n3\n4\n5\n12345 magic\nend\n");
	const browser = new LogBrowser(task);
	browser.refresh();
	assert.deepEqual(browser.screen(8, 3).rows, ["12345", "magic", "end"]);
	assert.deepEqual(browser.screen(8, 1).rows, ["end"]);
	proc.write("later\n");
	browser.refresh();
	browser.move(-1);
	assert.deepEqual(browser.screen(8, 1).rows, ["end"]);
	const hit = await searchLog(task, "magic", new AbortController().signal);
	assert.ok(hit);
	browser.show(hit);
	for (const width of [8, 80, 9]) {
		const frame = browser.screen(width, 1);
		assert.equal(frame.match, 0);
		assert.ok(frame.rows[0].includes("magic"));
	}
});

function viewer(task: Task) {
	let renders = 0;
	let closed = false;
	const tui = {
		terminal: { rows: 24 },
		requestRender: () => {
			renders++;
		},
	};
	const theme = { fg: (_color: string, t: string) => t, bold: (t: string) => t };
	const component = outputView(task, tui as never, theme as never, () => {
		closed = true;
	});
	const screen = (): string => component.render(80).join("\n");
	screen();
	return {
		screen,
		input: (...values: string[]): void => {
			for (const key of values) component.handleInput!(key);
		},
		closed: () => closed,
		renders: () => renders,
		dispose: () => component.dispose(),
	};
}

async function settled(screen: () => string): Promise<string> {
	for (let n = 0; n < 50 && screen().includes("Searching for"); n++)
		await new Promise<void>((resolve) => setImmediate(resolve));
	return screen();
}

it("the viewer searches, repeats with n, cancels cooperatively and releases timers on disposal", async () => {
	const { task, proc } = await fixture();
	proc.write(`older hit\n${output(3000)}newer hit\n${output(6000)}`);
	const v = viewer(task);
	try {
		v.input("/", "h", "i", "t", keys.enter);
		assert.match(v.screen(), /Searching for/);
		assert.match(await settled(v.screen), /newer hit/);
		v.input("n");
		assert.match(await settled(v.screen), /older hit/);
		v.input("n");
		assert.match(await settled(v.screen), /No earlier match/);
		v.input("/", "z", keys.enter, keys.escape);
		assert.equal(v.closed(), false);
		assert.doesNotMatch(v.screen(), /Searching for/);
		v.input("/", "q", "x", keys.escape);
		assert.equal(v.closed(), false);
		v.input("/", "x".repeat(257), keys.enter);
		assert.match(v.screen(), /Search too long/);
		v.input("q");
		assert.equal(v.closed(), true);
	} finally {
		v.dispose();
	}
	const renders = v.renders();
	await clock.tick(2);
	assert.equal(v.renders(), renders);
	assert.equal(task.readPosition, 0);
});

it("the viewer remains usable if a log disappears", async () => {
	const { task } = await fixture();
	unlinkSync(task.logPath);
	const v = viewer(task);
	try {
		assert.match(v.screen(), /log unavailable/);
		v.input(keys.home, "/", "a", keys.escape, "q");
		assert.ok(v.closed());
	} finally {
		v.dispose();
	}
});

it("randomized page walks across multiple cuts match a full line array", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.integer({ min: -1, max: 1 }), { minLength: 6, maxLength: 21 }),
			fc.integer({ min: 9, max: 86 }),
			async (steps, height) => {
				resetScenario();
				const { task, proc } = await fixture();
				proc.write(seq(1, 5200));
				const browser = new LogBrowser(task);
				browser.screen(60, height);
				browser.edge(false);
				let at = 1;
				for (let i = 0; i < Math.ceil(1995 / height); i++) {
					browser.move(height);
					at += height;
				}
				for (const direction of steps) {
					browser.move(direction * height);
					at += direction * height;
					const rows = browser.screen(60, height).rows;
					assert.deepEqual(
						rows,
						seq(at, at + height - 1)
							.trimEnd()
							.split("\n"),
					);
				}
			},
		),
		{ seed: 58101, numRuns: 15 },
	);
});
