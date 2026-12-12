// Concatenated gzip members form a normal .gz file. Only the live task needs
// the index. Its offsets refer to the physical log, including both markers.
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { gunzipSync, gzip } from "node:zlib";

const BLOCK_BYTES: number = 64 * 1024;
const compress = promisify(gzip);

export type GzipIndex = {
	/** Uncompressed bytes per full member. Keep this with the index across /reload. */
	blockBytes: number;
	size: number;
	/** Compressed start of each member, followed by the end of the file. */
	offsets: number[];
};

/** Publish the index only after the last write has succeeded. */
export async function writeGzip(plain: string, gz: string): Promise<GzipIndex> {
	const offsets = [0];
	let size = 0;
	async function member(raw: Buffer): Promise<Buffer> {
		const encoded = await compress(raw);
		size += raw.length;
		offsets.push(offsets[offsets.length - 1] + encoded.length);
		return encoded;
	}
	async function* blocks(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
		// A stream's highWaterMark is no guarantee of full, aligned reads.
		let carry: Buffer = Buffer.alloc(0);
		for await (const chunk of source) {
			const raw = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
			let start = 0;
			while (start + BLOCK_BYTES <= raw.length) {
				yield await member(raw.subarray(start, start + BLOCK_BYTES));
				start += BLOCK_BYTES;
			}
			carry = raw.subarray(start);
		}
		if (carry.length > 0 || size === 0) yield await member(carry);
	}
	await pipeline(
		createReadStream(plain, { highWaterMark: BLOCK_BYTES }),
		blocks,
		createWriteStream(gz, { mode: 0o600 }),
	);
	return { blockBytes: BLOCK_BYTES, size, offsets };
}

/** Inflate just the members intersecting [start, end), then trim the two edges. */
export function readGzip(
	{ blockBytes, size, offsets }: GzipIndex,
	read: (from: number, to: number) => Buffer,
	start: number,
	end: number,
): Buffer {
	if (start === end) return Buffer.alloc(0);
	const first = Math.floor(start / blockBytes);
	const after = Math.ceil(end / blockBytes);
	const base = first * blockBytes;
	const expected = Math.min(size, after * blockBytes) - base;
	// Leave one spare byte so a page (one or two members) fits in zlib's
	// first buffer, including the check for the end of the stream.
	const bytes = gunzipSync(read(offsets[first], offsets[after]), {
		chunkSize: Math.max(64, Math.min(2 * blockBytes, expected) + 1),
		maxOutputLength: expected,
	});
	if (bytes.length !== expected) throw new Error("Incomplete gzip member in task log");
	return bytes.subarray(start - base, end - base);
}
