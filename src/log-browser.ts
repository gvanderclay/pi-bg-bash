// Work in bounded, non-consuming log pages, including for a search far
// outside the visible tail. Each turn reads at most one older search page.
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { debugError } from "./debug.ts";
import { type LogPage, logPage } from "./output.ts";
import type { Task } from "./registry.ts";

export type Hit = { page: LogPage; index: number; following?: LogPage };

function read(task: Task, offset?: number, before?: number): LogPage {
	try {
		return logPage(task, offset, before);
	} catch (error) {
		debugError("viewer", error, { task: task.id });
		return { start: 0, next: 0, size: 0, text: "(log unavailable)", lf: false };
	}
}

function previousHit(page: LogPage, needle: string, before: number, following?: LogPage): Hit | undefined {
	if (before <= 0) return;
	// A very long line can span two pages. Include the start of its
	// continuation in the match, without rediscovering matches there.
	const suffix = page.lf ? "" : (following?.text.slice(0, needle.length - 1) ?? "");
	const index = (page.text + suffix).lastIndexOf(needle, Math.min(before, page.text.length) - 1);
	if (index < 0) return;
	return { page, index, following: index + needle.length > page.text.length ? following : undefined };
}

export async function searchLog(task: Task, needle: string, signal: AbortSignal, from?: Hit): Promise<Hit | undefined> {
	if (!needle) return;
	let page = from?.page ?? read(task);
	let following = from?.following;
	let before = from?.index ?? page.text.length;
	while (!signal.aborted && page.size) {
		const match = previousHit(page, needle, before, following);
		if (match) return match;
		if (!page.start) return;
		await new Promise<void>((resume) => setImmediate(resume));
		if (signal.aborted) return;
		following = page;
		page = read(task, undefined, page.start);
		if (page.start >= following.start) return;
		before = page.text.length;
	}
}

type Wrapped = { page: LogPage; rows: string[] };

function wrap(text: string, width: number): string[] {
	return wrapTextWithAnsi(text.replaceAll("\t", "    "), width);
}

function wrapped(page: LogPage, width: number): Wrapped {
	const text = page.text === "" && !page.size ? "(no output)" : page.text;
	return { page, rows: wrap(text, width) };
}

export type Screen = { rows: string[]; where: string; match?: number };

/** Hold at most the displayed page and its neighbour. A row scroll at a
 * page boundary keeps the other visible rows in place. */
export class LogBrowser {
	private readonly task: Task;
	private width = 80;
	private height = 1;
	private first: Wrapped;
	private next?: Wrapped;
	private top = 0;
	private following = true;
	private hit?: Hit;
	private matchRow = 0;

	constructor(task: Task) {
		this.task = task;
		this.first = wrapped(read(task), this.width);
		this.top = this.first.rows.length - 1;
	}

	private load(page: LogPage, top: number): void {
		this.first =
			page.text === this.first.page.text && !!page.size === !!this.first.page.size
				? { page, rows: this.first.rows }
				: wrapped(page, this.width);
		this.next = undefined;
		this.top = top;
	}

	refresh(): void {
		if (this.following) this.load(read(this.task), Infinity);
		else if (!this.next && !this.hit && this.first.page.next === this.first.page.size)
			this.load(read(this.task, this.first.page.start), this.top);
		this.fit();
	}

	edge(bottom: boolean): void {
		this.following = bottom;
		this.hit = undefined;
		this.load(read(this.task, bottom ? undefined : 0), bottom ? Infinity : 0);
		this.fit();
	}

	move(amount: number): void {
		this.hit = undefined;
		this.top += amount;
		if (this.top < 0 && this.first.page.start > 0) {
			const previous = wrapped(read(this.task, undefined, this.first.page.start), this.width);
			this.next = this.first;
			this.first = previous;
			this.top += previous.rows.length;
		}
		this.fit();
		this.following = this.last().page.next === this.last().page.size && this.top + this.height >= this.length();
	}

	show(hit: Hit): void {
		this.following = false;
		this.hit = hit;
		if (hit.following) {
			const combined = {
				...hit.page,
				next: hit.following.next,
				text: hit.page.text + hit.following.text,
				lf: hit.following.lf,
			};
			this.load(combined, 0);
		} else this.load(hit.page, 0);
		this.centerHit();
		this.fit();
	}

	private centerHit(): void {
		if (!this.hit) return;
		// Pi wraps whole words and trims spaces. Wrapping only the prefix
		// up to the hit can place it one row too early.
		const { page, rows } = this.first;
		const expanded = page.text.replaceAll("\t", "    ");
		const at = page.text.slice(0, this.hit.index).replaceAll("\t", "    ").length;
		let pos = 0;
		this.matchRow = rows.length - 1;
		for (const [i, row] of rows.entries()) {
			pos = expanded.indexOf(row, pos) + row.length;
			if (pos > at) {
				this.matchRow = i;
				break;
			}
		}
		this.top = Math.max(0, this.matchRow - Math.floor(this.height / 3));
	}

	private last(): Wrapped {
		return this.next ?? this.first;
	}

	private length(): number {
		return this.first.rows.length + (this.next?.rows.length ?? 0);
	}

	private fit(): void {
		this.top = Math.max(0, this.top);
		const page = this.first.page;
		if (!this.next && this.top + this.height > this.first.rows.length && page.next < page.size)
			this.next = wrapped(read(this.task, page.next), this.width);
		if (this.last().page.next >= this.last().page.size)
			this.top = Math.min(this.top, Math.max(0, this.length() - this.height));
		if (this.next && this.top >= this.first.rows.length) {
			this.top -= this.first.rows.length;
			this.first = this.next;
			this.next = undefined;
		}
	}

	screen(columns: number, lines: number): Screen {
		const width = Math.max(1, columns);
		const height = Math.max(1, lines);
		const resized = width !== this.width || height !== this.height;
		this.height = height;
		if (width !== this.width) {
			this.width = width;
			this.first = wrapped(this.first.page, width);
			if (this.next) this.next = wrapped(this.next.page, width);
		}
		if (this.following) this.top = Infinity;
		else if (resized) this.centerHit();
		this.fit();
		const rows = this.first.rows.slice(this.top, this.top + height);
		if (this.next) rows.push(...this.next.rows.slice(0, height - rows.length));
		const start = this.first.page.start;
		const last = this.last().page;
		const where =
			start === 0 && last.next === last.size
				? `lines ${this.top + 1}–${this.top + rows.length} of ${this.length()}`
				: `bytes ${start + 1}–${last.next} of ${last.size}`;
		return { rows, where, match: this.hit ? this.matchRow - this.top : undefined };
	}
}
