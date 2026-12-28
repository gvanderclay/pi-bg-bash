// What the agent reads of a command's output: no ANSI escape codes and no control
// characters but newline and tab. Mirrors the pipeline Pi applies to the user's
// `!` commands (`core/bash-executor.js` in @earendil-works/pi-coding-agent:
// `sanitizeBinaryOutput(stripAnsi(text)).replace(/\r/g, "")`). Pi does not export
// these helpers, so this is an own copy of `stripAnsi` (`utils/ansi.js`, derived
// from the MIT-licensed `ansi-regex` and `strip-ansi` by Sindre Sorhus) and of
// `sanitizeBinaryOutput` (`utils/shell.js`), as of Pi 1.12.0.

// ansi-regex: OSC sequences (ESC ] ... up to the first ST, which is BEL, ESC \ or
// 0x9c), then CSI and related: ESC or 8-bit CSI, optional intermediates and
// parameters, a final byte. A private prefix (<, =, >) is accepted only right
// after a real CSI introducer, so SGR mouse reports are stripped whole while
// keypad modes such as ESC = keep the digits that follow.
const ST = "(?:\\u0007|\\u001B\\u005C|\\u009C)";
const OSC_START = "\\u001B\\]";
const CSI_START = "(?:(?:\\u001B\\[|\\u009B)[<=>]|[\\u001B\\u009B][[\\]()#;?]*)(?:\\d{1,4}(?:[;:]\\d{0,4})*)?";
const CSI_FINAL = "[\\dA-PR-TZcf-nq-uy=><~]";
const ANSI = new RegExp(`(?:${OSC_START}[\\s\\S]*?${ST})|${CSI_START}${CSI_FINAL}`, "g");
const ANSI_FINAL = /^[\dA-PR-TZcf-nq-uy=><~]$/;
const ANSI_INTERMEDIATE = /^[[\]()#;?]$/;
const ANSI_PRIVATE_PREFIX = /^[<=>]$/;
const ANSI_PARAMETER = /^[\d;:]$/;

/** Pi's `stripAnsi`. */
function stripAnsi(value: string): string {
	if (!value.includes("\u001B") && !value.includes("\u009B")) return value;
	return value.replace(ANSI, "");
}

/** Pi's `sanitizeBinaryOutput`: C0 controls except tab, newline and carriage return, and U+FFF9–U+FFFB. */
function sanitizeBinaryOutput(value: string): string {
	return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

/** Output as the agent should read it: escape codes, control characters and carriage returns removed. */
export function sanitize(text: string): string {
	return sanitizeBinaryOutput(stripAnsi(text)).replace(/\r/g, "");
}

type StreamState = "text" | "escape" | "csi-start" | "csi" | "osc" | "osc-escape";
type StreamTransition = { state: StreamState; emit?: string; reprocess?: boolean };

const STREAM_HANDLERS: Record<StreamState, (char: string) => StreamTransition> = {
	text: (char: string) => {
		if (char === "\x1b") return { state: "escape" };
		if (char === "\x9b") return { state: "csi-start" };
		return { state: "text", emit: char };
	},
	escape: (char: string) => {
		if (char === "\x1b") return { state: "escape" };
		if (char === "\x9b") return { state: "csi-start" };
		if (char === "[") return { state: "csi-start" };
		if (char === "]") return { state: "osc" };
		return { state: "csi", reprocess: true };
	},
	"csi-start": (char: string) =>
		ANSI_PRIVATE_PREFIX.test(char) ? { state: "csi" } : { state: "csi", reprocess: true },
	csi: (char: string) => {
		if (ANSI_PARAMETER.test(char) || ANSI_INTERMEDIATE.test(char)) return { state: "csi" };
		if (ANSI_FINAL.test(char)) return { state: "text" };
		return { state: "text", reprocess: true };
	},
	osc: (char: string) => {
		if (char === "\x07" || char === "\x9c") return { state: "text" };
		if (char === "\x1b") return { state: "osc-escape" };
		return { state: "osc" };
	},
	"osc-escape": (char: string) => {
		if (char === "\\" || char === "\x07" || char === "\x9c") return { state: "text" };
		return { state: char === "\x1b" ? "osc-escape" : "osc" };
	},
};

/** Match live output without buffering potentially unbounded escape sequences. */
export function streamSanitizer(): (chunk: string, preview?: boolean) => string {
	let state: StreamState = "text";
	return (chunk: string, preview = false): string => {
		const initial = state;
		let text = "";
		for (const char of chunk) {
			let retry = true;
			while (retry) {
				const transition = STREAM_HANDLERS[state](char);
				state = transition.state;
				if (transition.emit !== undefined) text += transition.emit;
				retry = transition.reprocess === true;
			}
		}
		if (preview) state = initial;
		return sanitizeBinaryOutput(text).replace(/\r/g, "");
	};
}
