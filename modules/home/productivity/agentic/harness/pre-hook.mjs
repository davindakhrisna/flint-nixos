import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	captureFailureFixture,
	loadConfig,
	loadSession,
	logTrace,
	resolveSessionId,
	saveSession,
} from "./state.mjs";

const PROTECTED_PATTERNS = [
	/tsconfig.*\.json$/i,
	/^biome\.jsonc?$/i,
	/^\.eslintrc/i,
	/ruff\.toml$/i,
	/selene\.toml$/i,
	/statix\.toml$/i,
];

const SUPPRESSION_RE =
	/@ts-ignore|@ts-expect-error|eslint-disable|#\s*type:\s*ignore|--\s*selene:\s*allow|#\s*statix\s*ignore/;

const CATASTROPHIC_BASH_PATTERNS = [
	/\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+-[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*\s+-[a-zA-Z]*[rR]|-[a-zA-Z]*(?:[rR][a-zA-Z]*f|f[a-zA-Z]*[rR])[a-zA-Z]*|--(?:recursive|force)(?:\s+--(?:recursive|force))?)\b[^\n;|&]*?(?:^|\s)(?:\/\*?|~\/?|\$HOME\/?|\$\{HOME\}\/?)(?=$|\s|;|&&|\|\||\|)/,
];

const GIT_DESTRUCTIVE_BASH_PATTERNS = [
	/\bgit\s+reset\s+--hard\b/,
	/\bgit\s+push\b[^\n;|&]*(?:--force(?:-with-lease)?|\s-f(?:\s|$))/,
];

const BINARY_MEDIA_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".webp",
	".gif",
	".bmp",
	".ico",
	".heic",
	".heif",
	".avif",
	".tiff",
	".tif",
	".ppm",
	".pgm",
	".pbm",
	".pdf",
	".docx",
	".doc",
	".pptx",
	".ppt",
	".xlsx",
	".xls",
	".odt",
	".odp",
	".ods",
	".mp3",
	".wav",
	".m4a",
	".aac",
	".ogg",
	".opus",
	".flac",
	".mp4",
	".webm",
	".mkv",
	".mov",
	".zip",
	".tar",
	".gz",
	".bz2",
	".xz",
	".zst",
	".7z",
	".wasm",
	".sqlite",
	".db",
]);

const MEDIA_ARG_KEYS = [
	"ImageOptions",
	"DocumentOptions",
	"SpreadsheetOptions",
	"AudioOptions",
	"VideoOptions",
];

const ONE_SHOT_OVERRIDE_TTL_MS = 15 * 60 * 1000;

const SIMPLE_TRIVIAL_CMD_RE =
	/^(?:pwd|whoami|id|date|true|false|echo\s+[^|;&<>`]+|mkdir\s+[^|;&<>`]+|touch\s+[^|;&<>`]+|chmod\s+[^|;&<>`]+|mv\s+[^|;&<>`]+|cp\s+[^|;&<>`]+|rm\s+[^|;&<>`]+)$/;

const RTK_FALLBACK_RE =
	/^(git|cargo|npm|pnpm|yarn|pytest|go|docker|find|rg|grep|ls|diff|nix)\s+/;

const READ_TOOLS = new Set(["read", "read_file", "view_file", "View", "Read"]);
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
const SUBAGENT_TOOLS = new Set([
	"invoke_subagent",
	"define_subagent",
	"subagent",
	"task",
	"run_workflow",
	"swarm",
]);
const ALLOWED_CODEMODE_SERVERS = new Set([
	"flint-codemode",
	"flint-harness_flint-codemode",
]);
const ALLOWED_CODEMODE_TOOLS = new Set([
	"mcp_discover",
	"mcp_exec",
	"flint-codemode_mcp_discover",
	"flint-codemode_mcp_exec",
]);

let cachedHasRtk = null;
function hasRtk() {
	if (cachedHasRtk !== null) return cachedHasRtk;
	try {
		execFileSync("which", ["rtk"], { stdio: "ignore" });
		cachedHasRtk = true;
	} catch {
		cachedHasRtk = false;
	}
	return cachedHasRtk;
}

function isRegularFile(filePath) {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

export function isBinaryOrMediaFile(filePath, args = {}) {
	if (args && typeof args === "object") {
		for (const key of MEDIA_ARG_KEYS) {
			if (args[key] !== undefined) return true;
		}
	}
	const ext = path.extname(filePath).toLowerCase();
	if (ext && BINARY_MEDIA_EXTENSIONS.has(ext)) return true;
	if (!isRegularFile(filePath)) return false;
	let fd = -1;
	try {
		fd = fs.openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(8192);
		const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
		for (let i = 0; i < bytesRead; i++) {
			if (buf[i] === 0) return true;
		}
		return false;
	} catch {
		return false;
	} finally {
		if (fd >= 0) fs.closeSync(fd);
	}
}

export function countFileLines(filePath) {
	if (!isRegularFile(filePath)) return 0;
	const fd = fs.openSync(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(8192);
		let newlines = 0;
		let totalBytes = 0;
		let lastByte = 0;
		let bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
		while (bytesRead > 0) {
			totalBytes += bytesRead;
			lastByte = buf[bytesRead - 1];
			for (let i = 0; i < bytesRead; i++) {
				if (buf[i] === 10) newlines++;
			}
			bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
		}
		if (totalBytes === 0) return 0;
		return lastByte === 10 ? newlines : newlines + 1;
	} finally {
		fs.closeSync(fd);
	}
}

function extractPatchPaths(args) {
	if (typeof args.patchText !== "string" || !args.patchText) return [];
	const paths = [];
	for (const match of args.patchText.matchAll(
		/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm,
	)) {
		const p = match[1]?.trim();
		if (p) paths.push(p);
	}
	return paths;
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

function extractCommand(args) {
	return String(args.command ?? args.CommandLine ?? "");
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

function computeReadWindow(args) {
	const start = Number(args.StartLine ?? args.offset ?? 1);
	const end = Number(args.EndLine ?? 0);
	const limit = Number(args.limit ?? 0);
	if (Number.isFinite(end) && end > 0 && Number.isFinite(start) && start > 0) {
		return end - start + 1;
	}
	if (Number.isFinite(limit) && limit > 0) return limit;
	return 0;
}

export function shellQuote(str) {
	return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

export function maybeRewriteWithRtk(
	cmd,
	rtkAvailable = hasRtk(),
	runner = null,
) {
	const trimmed = cmd.trim();
	if (
		!rtkAvailable ||
		!trimmed ||
		trimmed.startsWith("rtk ") ||
		trimmed.startsWith("flint-harness ") ||
		trimmed.includes("RTK_DISABLED=1")
	) {
		return null;
	}

	// Prefer RTK's native Rust compound-command rewriter (`rtk rewrite`)
	try {
		const rewritten = runner
			? runner(trimmed)
			: execFileSync("rtk", ["rewrite", trimmed], {
					encoding: "utf8",
					timeout: 3000,
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
		if (rewritten && rewritten !== trimmed) {
			return rewritten;
		}
		return null;
	} catch {
		// Graceful fallback for simple single commands if `rtk rewrite` is unavailable
		if (
			!trimmed.includes("\n") &&
			!/[|;&<>`$()]/.test(trimmed) &&
			RTK_FALLBACK_RE.test(trimmed)
		) {
			return `rtk ${trimmed}`;
		}
		return null;
	}
}

export function shouldWrapWithShapedRunner(cmd, args = {}) {
	if (args.IsDaemon === true) return false;
	const trimmed = cmd.trim();
	if (!trimmed) return false;
	if (
		trimmed.startsWith("flint-harness ") ||
		trimmed.startsWith("flint-mcp-codemode")
	) {
		return false;
	}
	if (SIMPLE_TRIVIAL_CMD_RE.test(trimmed)) return false;
	return true;
}

export function evaluatePreHook(input, opts = {}) {
	if (process.env.FLINT_HARNESS_INTERNAL === "1" && !opts.ignoreInternalGuard) {
		return { decision: "allow" };
	}

	const config = opts.config ?? loadConfig();
	const cwd = input.cwd ?? process.cwd();
	const toolName = String(
		input.toolName ?? input.toolCall?.name ?? input.tool_name ?? "",
	);
	const args = input.args ?? input.toolCall?.args ?? input.input ?? {};
	const sessionId = resolveSessionId(
		input.conversationId ?? input.sessionId,
		cwd,
	);
	const session = opts.session ?? loadSession(sessionId);

	const currentUserInput =
		typeof input.lastUserInput === "string" ? input.lastUserInput.trim() : "";
	const turnKey =
		typeof input.turnId === "string" && input.turnId.trim()
			? input.turnId.trim()
			: currentUserInput;

	const harness =
		opts.harness ??
		input.harness ??
		(process.env.OPENCODE_SESSION_ID || process.env.OPENCODE
			? "opencode"
			: "agy");

	// Persist exact Antigravity metadata (modelName, originalSpec, lastUserInput, transcriptPath, lastHarness) on session
	let metaChanged = false;
	if (session.lastHarness !== harness) {
		session.lastHarness = harness;
		metaChanged = true;
	}
	if (
		typeof input.modelName === "string" &&
		input.modelName &&
		input.modelName !== "auto"
	) {
		if (session.parentModel !== input.modelName) {
			session.parentModel = input.modelName;
			metaChanged = true;
		}
	}
	if (currentUserInput) {
		if (session.lastUserInput !== currentUserInput) {
			session.lastUserInput = currentUserInput;
			metaChanged = true;
		}
		if (
			(!session.originalSpec || currentUserInput.length >= 24) &&
			session.originalSpec !== currentUserInput
		) {
			session.originalSpec = currentUserInput;
			metaChanged = true;
		}
	}
	if (typeof input.transcriptPath === "string" && input.transcriptPath) {
		if (session.transcriptPath !== input.transcriptPath) {
			session.transcriptPath = input.transcriptPath;
			metaChanged = true;
		}
	}
	if (metaChanged && !opts.dryRun) {
		saveSession(session);
	}

	const record = (decision, rule, reason = "") => {
		if (!opts.dryRun) {
			logTrace({
				phase: "pre",
				harness,
				sessionId,
				tool: toolName,
				decision,
				rule,
				reason: reason.slice(0, 200),
			});
		}
	};

	const denyOrEscalateOneShot = ({
		rule,
		target,
		reason,
		allowDirectAsk = false,
	}) => {
		const normTarget = String(target ?? "");
		if (allowDirectAsk) {
			const askReason = `PreHook one-shot confirmation (${rule}): ${reason} Approve ONCE for this tool call?`;
			record("force_ask", `${rule}:direct-ask`, askReason);
			return { decision: "force_ask", reason: askReason };
		}

		const prev = session.lastDenied;
		const canEscalate =
			prev &&
			prev.rule === rule &&
			prev.target === normTarget &&
			Boolean(turnKey) &&
			prev.turnKey !== turnKey &&
			Date.now() - (prev.ts ?? 0) <= ONE_SHOT_OVERRIDE_TTL_MS;

		if (canEscalate) {
			session.lastDenied = null;
			if (!opts.dryRun) saveSession(session);
			const askReason = `PreHook one-shot override approval (${rule}): ${reason} Approve ONCE for this tool call?`;
			record("force_ask", `${rule}:one-shot-override`, askReason);
			return { decision: "force_ask", reason: askReason };
		}

		session.lastDenied = {
			rule,
			target: normTarget,
			turnKey,
			ts: Date.now(),
		};
		if (!opts.dryRun) saveSession(session);
		const fullReason = `${reason} If the user explicitly wants to bypass this guardrail once, ask them to reply and retry on the next turn for a 1-click one-shot approval prompt.`;
		record("deny", rule, fullReason);
		return { decision: "deny", reason: fullReason };
	};

	// 1. Hard-reject direct MCP calls that bypass flint-codemode proxy
	if (toolName === "call_mcp_tool") {
		const server = String(args.ServerName ?? args.server ?? "");
		if (server && !ALLOWED_CODEMODE_SERVERS.has(server)) {
			const reason = `PreHook blocked direct MCP call to "${server}". All MCP servers MUST be called through "flint-codemode" (mcp_discover / mcp_exec) to avoid token bloat.`;
			return denyOrEscalateOneShot({
				rule: "mcp-codemode-only",
				target: server,
				reason,
			});
		}
	} else if (
		typeof input.externalMcpServer === "string" &&
		input.externalMcpServer &&
		!ALLOWED_CODEMODE_SERVERS.has(input.externalMcpServer)
	) {
		const reason = `PreHook blocked direct MCP call to "${input.externalMcpServer}". Move external MCP servers to ~/.config/flint-harness/mcp-servers.json and call through "flint-codemode" (mcp_discover / mcp_exec).`;
		return denyOrEscalateOneShot({
			rule: "mcp-codemode-only",
			target: input.externalMcpServer,
			reason,
		});
	} else if (
		toolName.startsWith("mcp_") &&
		!ALLOWED_CODEMODE_TOOLS.has(toolName)
	) {
		const reason = `PreHook blocked direct MCP tool "${toolName}". Route through flint-codemode (mcp_discover / mcp_exec).`;
		return denyOrEscalateOneShot({
			rule: "mcp-codemode-only",
			target: toolName,
			reason,
		});
	}

	// 2. Gate subagent invocations (no subagents unless asked)
	if (SUBAGENT_TOOLS.has(toolName)) {
		const reason = `PreHook: Subagent tool "${toolName}" requires explicit user permission (rule: no subagents unless asked).`;
		record("force_ask", "no-unasked-subagents", reason);
		return { decision: "force_ask", reason };
	}

	// 3. Bash: block destructive commands, rewrite via `rtk rewrite`, and wrap non-daemon Antigravity commands in `flint-harness run`
	if (BASH_TOOLS.has(toolName)) {
		const cmd = extractCommand(args);
		if (CATASTROPHIC_BASH_PATTERNS.some((re) => re.test(cmd))) {
			const reason = `PreHook blocked catastrophic command: ${cmd}`;
			record("deny", "destructive-bash", reason);
			if (!opts.dryRun) {
				captureFailureFixture({
					kind: "pre-hook",
					key: `destructive:${cmd.slice(0, 60)}`,
					input: { toolName, args: { command: cmd } },
					expectedDecision: "deny",
				});
			}
			return { decision: "deny", reason };
		}

		if (GIT_DESTRUCTIVE_BASH_PATTERNS.some((re) => re.test(cmd))) {
			const reason = `PreHook blocked destructive command: ${cmd}`;
			const res = denyOrEscalateOneShot({
				rule: "destructive-bash",
				target: cmd.trim().slice(0, 120),
				reason,
			});
			if (res.decision === "deny" && !opts.dryRun) {
				captureFailureFixture({
					kind: "pre-hook",
					key: `destructive:${cmd.slice(0, 60)}`,
					input: { toolName, args: { command: cmd } },
					expectedDecision: "deny",
				});
			}
			return res;
		}

		const rtkCmd = maybeRewriteWithRtk(cmd, opts.rtkAvailable, opts.rtkRunner);
		const nextCmd = rtkCmd ?? cmd;
		const isAntigravity = toolName === "run_command" || opts.harness === "agy";
		const shouldShape =
			isAntigravity && shouldWrapWithShapedRunner(nextCmd, args);

		if (shouldShape) {
			const wrapped = `flint-harness run -- ${shellQuote(nextCmd)}`;
			const key = "CommandLine" in args ? "CommandLine" : "command";
			record("allow", rtkCmd ? "rtk+shaped-run" : "shaped-run", wrapped);
			return {
				decision: "allow",
				overwrite: { [key]: wrapped },
			};
		}

		if (rtkCmd) {
			const key = "CommandLine" in args ? "CommandLine" : "command";
			record("allow", "rtk-rewrite", rtkCmd);
			return {
				decision: "allow",
				overwrite: { [key]: rtkCmd },
			};
		}
		return { decision: "allow" };
	}

	// 4. Raw file reads > maxRawReadLines (200): deny unbounded text reads (skip binary/media files), allow one-shot user-confirmed override
	if (READ_TOOLS.has(toolName)) {
		const rawPath = extractPath(args);
		if (!rawPath) return { decision: "allow" };
		const abs = path.resolve(cwd, rawPath);
		if (isBinaryOrMediaFile(abs, args)) return { decision: "allow" };
		const totalLines = countFileLines(abs);
		if (totalLines > config.maxRawReadLines) {
			const win = computeReadWindow(args);
			if (win <= 0 || win > config.maxSliceLines) {
				const reason = `PreHook blocked raw read of ${rawPath} (${totalLines} lines > ${config.maxRawReadLines}). Query TokenSave via flint-codemode (mcp_exec) first, then pass a targeted slice <=${config.maxSliceLines} lines.`;
				return denyOrEscalateOneShot({
					rule: "tokensave-raw-read-cap",
					target: abs,
					reason,
				});
			}
		}
		return { decision: "allow" };
	}

	// 5. Write / Edit guards: protected linter configs, zero-suppression, no unasked .md, doom-loop check
	if (WRITE_TOOLS.has(toolName)) {
		const rawPath = extractPath(args);
		const targetPaths = rawPath ? [rawPath] : extractPatchPaths(args);

		for (const p of targetPaths) {
			const base = path.basename(p);
			if (PROTECTED_PATTERNS.some((re) => re.test(base))) {
				const reason = `PreHook blocked edit to protected config "${base}". Fix the underlying code instead of weakening linters.`;
				const userNamedConfig =
					Boolean(currentUserInput) &&
					currentUserInput.toLowerCase().includes(base.toLowerCase());
				return denyOrEscalateOneShot({
					rule: "protected-linter-config",
					target: path.resolve(cwd, p),
					reason,
					allowDirectAsk: userNamedConfig,
				});
			}
		}

		const hasNonMarkdownTarget = targetPaths.some(
			(p) => !p.toLowerCase().endsWith(".md"),
		);
		const written = extractWrittenText(args);
		if (hasNonMarkdownTarget && SUPPRESSION_RE.test(written)) {
			const reason =
				"PreHook blocked linter/type suppression directive (Zero-Suppression Law). Fix the root cause instead.";
			return denyOrEscalateOneShot({
				rule: "zero-suppression",
				target: targetPaths.map((p) => path.resolve(cwd, p)).join(","),
				reason,
			});
		}

		for (const p of targetPaths) {
			const abs = path.resolve(cwd, p);
			// Doom-loop breaker check before allowing another blind edit on a stuck file
			const fileHist = session.fileHistory?.[abs];
			if (
				fileHist &&
				(fileHist.oscillating ||
					fileHist.consecutiveFails >= config.doomLoopEditThreshold)
			) {
				fileHist.consecutiveFails = 0;
				fileHist.oscillating = false;
				session.doomResetCount = (session.doomResetCount ?? 0) + 1;
				if (!opts.dryRun) saveSession(session);
				const reason = `DOOM-LOOP BREAKER triggered on ${p} (repeated failures or A->B->A oscillation). STOP editing blindly: (1) re-diagnose root cause via TokenSave/LSP, (2) state a new strategy, or (3) ask the user via ask_question/question (Yes/No) if they want to run \`flint-harness speculate -n 3\` parallel worktree search.`;
				record("deny", "doom-loop-breaker", reason);
				return { decision: "deny", reason };
			}

			// Gate creating new markdown files outside artifact directories
			const relFromCwd = path.relative(path.resolve(cwd), abs);
			const isProjectTmp =
				relFromCwd === ".tmp" || relFromCwd.startsWith(`.tmp${path.sep}`);
			const isArtifact =
				isProjectTmp ||
				abs.includes("/.gemini/antigravity-cli/brain/") ||
				abs.includes("/.config/opencode/");
			if (
				p.toLowerCase().endsWith(".md") &&
				!isArtifact &&
				!isRegularFile(abs)
			) {
				const reason = `PreHook: Creating new markdown file "${p}" requires explicit user approval (rule: no markdown unless asked).`;
				record("force_ask", "no-unasked-markdown", reason);
				return { decision: "force_ask", reason };
			}
		}
	}

	return { decision: "allow" };
}
