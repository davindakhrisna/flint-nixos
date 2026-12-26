import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { formatBlastRadiusHint } from "./blast-radius.mjs";
import {
	extractCommand,
	recordEvidenceRun,
	unwrapFlintRunCommand,
} from "./evidence.mjs";
import { shapeOutput } from "./output-shaper.mjs";
import {
	captureFailureFixture,
	loadConfig,
	loadSession,
	logTrace,
	resolveSessionId,
	saveSession,
} from "./state.mjs";

const execFileAsync = promisify(execFile);

const WRITE_TOOLS = new Set([
	"write",
	"edit",
	"patch",
	"write_file",
	"edit_file",
	"hashline_edit",
	"replace_file_content",
	"multi_replace_file_content",
]);
const BASH_TOOLS = new Set(["bash", "run_command", "shell"]);

function isRegularFile(filePath) {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function hasAncestorFile(startDir, fileName) {
	let dir = startDir;
	while (true) {
		if (fs.existsSync(path.join(dir, fileName))) return true;
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

function extractPath(args) {
	return String(
		args.path ??
			args.Path ??
			args.file_path ??
			args.filePath ??
			args.AbsolutePath ??
			args.TargetFile ??
			"",
	);
}

function extractPaths(args) {
	const direct = extractPath(args);
	if (direct) return [direct];
	if (typeof args.patchText !== "string" || !args.patchText) return [];
	const paths = [];
	for (const match of args.patchText.matchAll(
		/^\*\*\* (?:Add|Update) File:\s*(.+)$/gm,
	)) {
		const p = match[1]?.trim();
		if (p) paths.push(p);
	}
	return paths;
}

function extractWrittenText(args) {
	const parts = [];
	for (const key of [
		"content",
		"Content",
		"newText",
		"newString",
		"new_string",
		"patchText",
		"Replacement",
		"ReplacementContent",
	]) {
		if (typeof args[key] === "string") parts.push(args[key]);
	}
	const edits = args.edits ?? args.Edits;
	if (Array.isArray(edits)) {
		for (const e of edits) {
			if (!e || typeof e !== "object") continue;
			for (const k of ["newText", "newString", "Replacement", "new_string"]) {
				if (typeof e[k] === "string") parts.push(e[k]);
			}
		}
	}
	return parts.join("\n");
}

export function detectDisciplineWarnings(writtenText, filePath) {
	if (!writtenText || filePath.toLowerCase().endsWith(".md")) return [];
	const warnings = [];
	const lines = writtenText
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length === 0) return [];

	if (/\b(?:TODO|FIXME|HACK|XXX)\b/.test(writtenText)) {
		warnings.push(
			"Discipline warning (No Quick Fixes): TODO/FIXME/HACK/XXX detected in written code — resolve root cause instead of leaving temporary placeholders.",
		);
	}
	if (/catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(writtenText)) {
		warnings.push(
			"Discipline warning (No Quick Fixes): Empty catch {} block silently swallows errors — handle or propagate explicitly.",
		);
	}
	if (lines.length >= 10) {
		const commentLines = lines.filter(
			(l) =>
				l.startsWith("//") ||
				l.startsWith("/*") ||
				l.startsWith("*") ||
				(l.startsWith("#") && !l.startsWith("#!")),
		).length;
		const ratio = commentLines / lines.length;
		if (ratio > 0.35) {
			warnings.push(
				`Discipline warning (No Unnecessary Comments): ${Math.round(ratio * 100)}% of added lines are comments — keep only non-obvious invariants unless comments were requested.`,
			);
		}
	}
	return warnings;
}

async function runCmd(cmd, args, cwd) {
	try {
		await execFileAsync(cmd, args, {
			cwd,
			encoding: "utf8",
			timeout: 30000,
		});
		return { ok: true, out: "" };
	} catch (err) {
		const e = err;
		if (e.code === "ENOENT") return { ok: true, out: "", missing: true };
		const raw =
			[e.stdout, e.stderr].filter(Boolean).join("\n").trim() ||
			e.message ||
			"command failed";
		return { ok: false, out: raw };
	}
}

function normalizeErrorSignature(text) {
	return text
		.replace(/\d+:\d+/g, "L:C")
		.replace(/line \d+/gi, "line N")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 180);
}

async function verifySingleFile(abs, cwd) {
	const ext = path.extname(abs).toLowerCase();
	const failures = [];

	if (
		[
			".ts",
			".tsx",
			".js",
			".jsx",
			".mjs",
			".cjs",
			".svelte",
			".json",
			".jsonc",
		].includes(ext)
	) {
		const fmt = await runCmd("biome", ["format", "--write", abs], cwd);
		if (!fmt.ok) failures.push(`Biome Format:\n${fmt.out}`);
		const res = await runCmd(
			"biome",
			["check", abs, "--max-diagnostics=4"],
			cwd,
		);
		if (!res.ok) failures.push(`Biome:\n${res.out}`);
	} else if (ext === ".nix") {
		const fmt = await runCmd("alejandra", ["--quiet", abs], cwd);
		if (!fmt.ok) failures.push(`Alejandra:\n${fmt.out}`);
		for (const [label, cmd, args] of [
			["Nix Syntax", "nix-instantiate", ["--parse", abs]],
			["Statix", "statix", ["check", abs]],
			["Deadnix", "deadnix", ["--fail", abs]],
		]) {
			const res = await runCmd(cmd, args, cwd);
			if (!res.ok) {
				failures.push(`${label}:\n${res.out}`);
				break;
			}
		}
	} else if (ext === ".py") {
		const fmt = await runCmd("ruff", ["format", abs], cwd);
		if (!fmt.ok) failures.push(`Ruff Format:\n${fmt.out}`);
		const res = await runCmd(
			"ruff",
			["check", "--output-format=concise", abs],
			cwd,
		);
		if (!res.ok) failures.push(`Ruff:\n${res.out}`);
	} else if (ext === ".lua" || ext === ".luau") {
		const fmt = await runCmd("stylua", [abs], cwd);
		if (!fmt.ok) failures.push(`StyLua:\n${fmt.out}`);
		if (hasAncestorFile(path.dirname(abs), "selene.toml")) {
			const res = await runCmd("selene", [abs], cwd);
			if (!res.ok) failures.push(`Selene:\n${res.out}`);
		} else if (ext === ".lua") {
			const res = await runCmd("luac", ["-p", abs], cwd);
			if (!res.ok) failures.push(`Lua Syntax:\n${res.out}`);
		}
	} else if (ext === ".sh" || ext === ".bash") {
		const fmt = await runCmd("shfmt", ["-w", abs], cwd);
		if (!fmt.ok) failures.push(`shfmt:\n${fmt.out}`);
		const res = await runCmd("shellcheck", ["-f", "gcc", abs], cwd);
		if (!res.ok) failures.push(`ShellCheck:\n${res.out}`);
	}

	return failures;
}

export async function evaluatePostHook(input, opts = {}) {
	if (process.env.FLINT_HARNESS_INTERNAL === "1" && !opts.ignoreInternalGuard) {
		return { ok: true, notes: [] };
	}

	const config = opts.config ?? loadConfig();
	const cwd = input.cwd ?? process.cwd();
	const harness =
		opts.harness ??
		input.harness ??
		(process.env.OPENCODE_SESSION_ID || process.env.OPENCODE
			? "opencode"
			: "agy");
	const toolName = String(
		input.toolName ?? input.toolCall?.name ?? input.tool_name ?? "",
	);
	const args = input.args ?? input.toolCall?.args ?? input.input ?? {};
	const sessionId = resolveSessionId(
		input.sessionId ?? input.conversationId,
		cwd,
	);
	const session = opts.session ?? loadSession(sessionId);

	if (BASH_TOOLS.has(toolName)) {
		const cmd = extractCommand(args);
		const unwrapped = unwrapFlintRunCommand(cmd);
		if (cmd && !unwrapped.wrapped) {
			const exitCode =
				typeof input.exitCode === "number"
					? input.exitCode
					: input.error
						? 1
						: 0;
			const output =
				typeof input.output === "string"
					? input.output
					: input.error
						? String(input.error)
						: "";
			const recorded = recordEvidenceRun(session, {
				cmd,
				exitCode,
				output,
				harness,
				cwd,
			});
			if (recorded && !opts.dryRun) {
				saveSession(session);
				logTrace({
					phase: "evidence",
					harness,
					sessionId,
					cmd: recorded.cmd,
					exitCode: recorded.exitCode,
					ok: recorded.ok,
				});
			}
		}
	}

	// Track repeated command/tool errors for doom-loop detection (ignore user-cancelled prompts)
	if (
		input.error &&
		toolName !== "question" &&
		toolName !== "ask_question" &&
		toolName !== "ask_user"
	) {
		const sig = normalizeErrorSignature(`${toolName}:${input.error}`);
		session.errorCounts[sig] = (session.errorCounts[sig] ?? 0) + 1;
		const count = session.errorCounts[sig];
		if (!opts.dryRun) {
			saveSession(session);
			logTrace({
				phase: "post",
				harness,
				sessionId,
				tool: toolName,
				error: sig,
				count,
			});
		}
		if (count >= config.doomLoopErrorThreshold) {
			session.errorCounts[sig] = 0;
			if (!opts.dryRun) {
				saveSession(session);
				captureFailureFixture({
					kind: "doom-loop-error",
					key: sig,
					tool: toolName,
					error: sig,
				});
			}
			return {
				ok: false,
				doomLoop: true,
				message: `DOOM-LOOP BREAKER: "${toolName}" failed with the same error ${count}x. STOP repeating the same command. Re-diagnose the root cause or ask the user (Yes/No) to launch \`flint-harness speculate -n 3\`.`,
			};
		}
		return { ok: true, notes: [] };
	}

	if (!WRITE_TOOLS.has(toolName)) {
		return { ok: true, notes: [] };
	}

	const targets = extractPaths(args);
	if (targets.length === 0) return { ok: true, notes: [] };

	const writtenText = extractWrittenText(args);
	const allFailures = [];
	const notes = [];
	let anyOscillating = false;
	let doomResetCountExceeded = false;
	let firstAbs = "";

	for (const rawPath of targets) {
		const abs = path.resolve(cwd, rawPath);
		if (!isRegularFile(abs)) continue;
		if (!firstAbs) firstAbs = abs;

		// Track edited files & content hash oscillation (A -> B -> A)
		if (!session.editedFiles.includes(abs)) {
			session.editedFiles.push(abs);
		}
		session.lastEditAt = Date.now();
		const contentHash = crypto
			.createHash("sha256")
			.update(fs.readFileSync(abs))
			.digest("hex")
			.slice(0, 12);
		const hist = session.fileHistory[abs] ?? {
			hashes: [],
			consecutiveFails: 0,
			oscillating: false,
		};
		if (
			hist.hashes.length >= 2 &&
			hist.hashes[hist.hashes.length - 2] === contentHash &&
			hist.hashes[hist.hashes.length - 1] !== contentHash
		) {
			hist.oscillating = true;
		}
		hist.hashes = [...hist.hashes.slice(-5), contentHash];
		session.fileHistory[abs] = hist;
		if (hist.oscillating) anyOscillating = true;

		const failures = opts.skipVerify ? [] : await verifySingleFile(abs, cwd);
		if (failures.length > 0) {
			hist.consecutiveFails += 1;
			if (
				hist.oscillating ||
				hist.consecutiveFails >= config.doomLoopEditThreshold
			) {
				doomResetCountExceeded = true;
			}
			allFailures.push(
				`[${path.relative(cwd, abs)}]\n${failures.join("\n\n")}`,
			);
			if (!opts.dryRun) {
				logTrace({
					phase: "post-edit",
					harness,
					sessionId,
					file: path.relative(cwd, abs),
					ok: false,
					consecutiveFails: hist.consecutiveFails,
				});
			}
		} else {
			hist.consecutiveFails = 0;
			if (!opts.dryRun) {
				logTrace({
					phase: "post-edit",
					harness,
					sessionId,
					file: path.relative(cwd, abs),
					ok: true,
					oscillating: hist.oscillating,
				});
			}
			const blast = formatBlastRadiusHint(
				cwd,
				abs,
				config.blastRadiusThreshold,
			);
			if (blast) notes.push(blast);
		}
	}

	if (!firstAbs) return { ok: true, notes: [] };
	if (!opts.dryRun) saveSession(session);

	if (allFailures.length > 0) {
		const shaped = shapeOutput(allFailures.join("\n\n"), {
			cwd,
			maxLines: config.outputMaxLines,
			maxChars: config.outputMaxChars,
		});
		const doomNote = doomResetCountExceeded
			? "\n\nDOOM-LOOP WARNING: Repeated failures or A->B->A oscillation detected on this file. Reset strategy before editing again."
			: "";
		return {
			ok: false,
			message: `PostHook VERIFICATION FAILED:\n${shaped.text}${doomNote}`,
		};
	}

	if (anyOscillating) {
		notes.push(
			"DOOM-LOOP WARNING: A->B->A edit oscillation detected on this file. Next edit will require a strategy reset.",
		);
	}
	const disciplineWarnings = detectDisciplineWarnings(writtenText, firstAbs);
	notes.push(...disciplineWarnings);

	return { ok: true, notes };
}
