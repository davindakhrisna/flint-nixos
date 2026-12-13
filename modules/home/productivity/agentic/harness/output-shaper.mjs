import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureDir, PATHS } from "./state.mjs";

const ANSI_ESCAPE = String.fromCharCode(27);
const ANSI_RE = new RegExp(
	`${ANSI_ESCAPE}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^\\u0007]*\\u0007)`,
	"g",
);

const NOISE_FRAME_RE =
	/(?:node:internal\/|node_modules\/|\/nix\/store\/[^/]+-python[^/]*\/|\/nix\/store\/[^/]+-nodejs[^/]*\/|site-packages\/|rustc\/[0-9a-f]+\/|runtime\/proc\.go|testing\/testing\.go)/;

export function stripAnsi(text) {
	return String(text ?? "")
		.replace(ANSI_RE, "")
		.replace(/\r\n/g, "\n");
}

function collapseStackFrames(lines, cwd) {
	const out = [];
	let skippedFrames = 0;
	const normCwd = cwd ? path.resolve(cwd) : "";

	const flushSkipped = () => {
		if (skippedFrames > 0) {
			out.push(`  ... (${skippedFrames} internal/library frames omitted)`);
			skippedFrames = 0;
		}
	};

	for (const line of lines) {
		const isFrame =
			/^\s+at\s+/.test(line) ||
			/^\s+File\s+"[^"]+",\s+line\s+\d+/.test(line) ||
			/^\s+\d+:\s+0x[0-9a-f]+/.test(line);

		if (
			isFrame &&
			NOISE_FRAME_RE.test(line) &&
			(!normCwd || !line.includes(normCwd))
		) {
			skippedFrames++;
			continue;
		}
		flushSkipped();
		out.push(line);
	}
	flushSkipped();
	return out;
}

function collapseRepeats(lines) {
	const out = [];
	let prev = null;
	let count = 0;
	let blankRun = 0;

	const flushRepeat = () => {
		if (count > 1) {
			out.push(`  ... (repeated ${count}x)`);
		}
		count = 0;
	};

	for (const raw of lines) {
		const line = raw.trimEnd();
		if (line === "") {
			flushRepeat();
			prev = null;
			blankRun++;
			if (blankRun <= 1) out.push("");
			continue;
		}
		blankRun = 0;
		if (line === prev) {
			count++;
			continue;
		}
		flushRepeat();
		prev = line;
		count = 1;
		out.push(line);
	}
	flushRepeat();
	return out;
}

function writeSpillover(rawText) {
	try {
		ensureDir(PATHS.spilloverDir);
		const id = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
		const file = path.join(PATHS.spilloverDir, `out-${id}.txt`);
		fs.writeFileSync(file, rawText, "utf8");
		return file;
	} catch {
		return null;
	}
}

export function shapeOutput(rawText, opts = {}) {
	const maxLines = opts.maxLines ?? 120;
	const maxChars = opts.maxChars ?? 6000;
	const cwd = opts.cwd ?? "";

	const clean = stripAnsi(rawText);
	const rawBytes = Buffer.byteLength(clean, "utf8");
	let lines = clean.split("\n");
	lines = collapseStackFrames(lines, cwd);
	lines = collapseRepeats(lines);

	let shaped = lines.join("\n").trim();
	let truncated = false;
	let spilloverPath = null;

	if (lines.length > maxLines || shaped.length > maxChars) {
		truncated = true;
		spilloverPath = writeSpillover(clean);

		const headCount = Math.max(Math.floor(maxLines * 0.65), 20);
		const tailCount = Math.max(Math.floor(maxLines * 0.25), 10);
		let compactLines = lines;
		if (lines.length > maxLines) {
			const omitted = lines.length - headCount - tailCount;
			compactLines = [
				...lines.slice(0, headCount),
				`... [${omitted} lines omitted] ...`,
				...lines.slice(-tailCount),
			];
		}
		shaped = compactLines.join("\n");
		if (shaped.length > maxChars) {
			const headChars = Math.floor(maxChars * 0.7);
			const tailChars = Math.floor(maxChars * 0.22);
			shaped = `${shaped.slice(0, headChars)}\n... [${shaped.length - headChars - tailChars} chars omitted] ...\n${shaped.slice(-tailChars)}`;
		}
		const note = spilloverPath
			? `\n[distilled ${rawBytes}B -> ${Buffer.byteLength(shaped, "utf8")}B; full output: ${spilloverPath}]`
			: `\n[distilled ${rawBytes}B -> ${Buffer.byteLength(shaped, "utf8")}B]`;
		shaped += note;
	}

	return {
		text: shaped,
		rawBytes,
		shapedBytes: Buffer.byteLength(shaped, "utf8"),
		truncated,
		spilloverPath,
	};
}
