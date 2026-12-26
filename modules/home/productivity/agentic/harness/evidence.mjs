import * as fs from "node:fs";
import * as path from "node:path";

const MAX_EVIDENCE_RUNS = 20;

const VERIFY_CMD_PATTERNS = [
	/\b(?:npm|pnpm|yarn|bun)\s+(?:test|t|run\s+(?:test|check|lint|typecheck|build|verify|smoke|e2e|ci)(?::[\w-]+)?)\b/,
	/\b(?:npx|bunx|pnpm\s+exec|yarn)\s+(?:vitest|jest|mocha|playwright|cypress|tsc|biome|eslint|pytest|ruff)\b/,
	/\bnode\s+(?:--test|--check)\b/,
	/\b(?:vitest|jest|mocha|ava|playwright|cypress|tsc)\b/,
	/\bcargo\s+(?:test|check|clippy|build|nextest)\b/,
	/\bgo\s+(?:test|vet|build)\b/,
	/\b(?:pytest|python3?\s+-m\s+(?:pytest|unittest))\b/,
	/\bruff\s+check\b/,
	/\bbiome\s+(?:check|ci)\b/,
	/\b(?:alejandra\s+--check|statix\s+check|deadnix|nix-instantiate\s+--parse|shellcheck|selene|stylua\s+--check|shfmt\s+-d)\b/,
	/\bnix\s+(?:flake\s+check|build|eval)\b/,
	/\bnh\s+os\s+(?:build|test|switch|dry-build)\b/,
	/\bmake\s+(?:test|check|verify|build|lint|e2e|smoke)\b/,
	/\b(?:just|task)\s+(?:test|check|verify|build|lint|e2e|smoke)\b/,
	/(?:^|\/)scripts\/(?:check|test|verify|smoke|e2e)\.sh\b/,
	/\bflint-harness\s+eval\b/,
	/\b(?:curl|wget)\s+[^\n]*https?:\/\/(?:127\.0\.0\.1|localhost)/,
];

const IGNORED_LEAD_COMMANDS = new Set([
	"echo",
	"printf",
	"cat",
	"head",
	"tail",
	"ls",
	"pwd",
	"whoami",
	"id",
	"date",
	"true",
	"false",
	"rg",
	"grep",
	"find",
	"fd",
	"wc",
	"mkdir",
	"touch",
	"chmod",
	"chown",
	"mv",
	"cp",
	"rm",
	"cd",
	"export",
	"test",
	"[",
]);

function stripEnvAndWrappers(segment) {
	let s = segment.trim();
	while (true) {
		const envMatch = s.match(
			/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+(.*)$/,
		);
		if (envMatch) {
			s = envMatch[1].trim();
			continue;
		}
		if (s.startsWith("rtk ")) {
			s = s.slice(4).trim();
			continue;
		}
		if (s.startsWith("timeout ")) {
			const parts = s.split(/\s+/);
			let idx = 1;
			while (
				idx < parts.length &&
				(parts[idx].startsWith("-") || /^\d+[smhd]?$/.test(parts[idx]))
			) {
				idx++;
			}
			s = parts.slice(idx).join(" ").trim();
			continue;
		}
		if (s.startsWith("env ")) {
			s = s.slice(4).trim();
			continue;
		}
		break;
	}
	return s;
}

function loadDeclaredVerifyCmds(cwd) {
	if (!cwd) return [];
	const cfgPath = path.join(cwd, ".flint-verify.json");
	if (!fs.existsSync(cfgPath)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
		const items = Array.isArray(parsed.runtimeChecks)
			? parsed.runtimeChecks
			: [];
		const cmds = [];
		for (const item of items) {
			if (!item || typeof item.cmd !== "string" || !item.cmd.trim()) continue;
			const args = Array.isArray(item.args)
				? item.args.map(String).filter(Boolean)
				: [];
			cmds.push([item.cmd.trim(), ...args].join(" "));
		}
		return cmds;
	} catch {
		return [];
	}
}

export function extractCommand(args) {
	if (!args || typeof args !== "object") return "";
	for (const k of ["CommandLine", "command", "cmd"]) {
		if (typeof args[k] === "string" && args[k].trim()) return args[k];
	}
	return "";
}

export function unwrapFlintRunCommand(cmd) {
	const trimmed = String(cmd ?? "").trim();
	const m = trimmed.match(/^flint-harness\s+run\s+--\s+(.+)$/s);
	if (!m) return { wrapped: false, inner: trimmed };
	let inner = m[1].trim();
	if (
		(inner.startsWith("'") && inner.endsWith("'")) ||
		(inner.startsWith('"') && inner.endsWith('"'))
	) {
		inner = inner.slice(1, -1).replace(/'\\''/g, "'");
	}
	return { wrapped: true, inner };
}

export function isVerificationCommand(rawCmd, cwd = "") {
	const { inner } = unwrapFlintRunCommand(rawCmd);
	const cmd = inner.trim();
	if (!cmd) return false;

	const declared = loadDeclaredVerifyCmds(cwd);
	const segments = cmd
		.split(/(?:&&|\|\||;|\n)/)
		.map((s) => stripEnvAndWrappers(s))
		.filter(Boolean);

	for (const seg of segments) {
		const firstToken = seg.split(/\s+/)[0] ?? "";
		if (IGNORED_LEAD_COMMANDS.has(firstToken)) continue;
		if (firstToken === "git") {
			if (/^git\s+(?:diff|status|log|show|rev-parse|branch)\b/.test(seg)) {
				continue;
			}
		}
		for (const d of declared) {
			if (seg === d || seg.startsWith(`${d} `)) return true;
		}
		for (const re of VERIFY_CMD_PATTERNS) {
			if (re.test(seg)) return true;
		}
	}
	return false;
}

export function recordEvidenceRun(
	session,
	{ cmd, exitCode, output = "", harness = "", cwd = "", now = Date.now() },
) {
	if (!session || typeof session !== "object") return null;
	if (!isVerificationCommand(cmd, cwd)) return null;

	const { inner } = unwrapFlintRunCommand(cmd);
	const code = typeof exitCode === "number" ? exitCode : 0;
	const ok = code === 0;
	const summary = String(output ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 220);

	const entry = {
		ts: now,
		iso: new Date(now).toISOString(),
		cmd: inner.slice(0, 200),
		exitCode: code,
		ok,
		harness: harness || "unknown",
		summary,
	};

	const existing = Array.isArray(session.evidenceRuns)
		? session.evidenceRuns
		: [];
	session.evidenceRuns = [...existing.slice(-(MAX_EVIDENCE_RUNS - 1)), entry];
	return entry;
}

export function evaluateEvidenceStatus(session) {
	const editedFiles = Array.isArray(session?.editedFiles)
		? session.editedFiles
		: [];
	const hasEdits = editedFiles.length > 0;
	const lastEditAt =
		typeof session?.lastEditAt === "number" ? session.lastEditAt : 0;
	const runs = Array.isArray(session?.evidenceRuns) ? session.evidenceRuns : [];

	const freshRuns = runs.filter(
		(r) => typeof r?.ts === "number" && r.ts >= lastEditAt,
	);
	const freshPasses = freshRuns.filter((r) => r.ok === true);
	const freshFails = freshRuns.filter((r) => r.ok === false);
	const anyPass = runs.some((r) => r.ok === true);

	const latestRun = runs.length > 0 ? runs[runs.length - 1] : null;
	const latestPass =
		freshPasses.length > 0 ? freshPasses[freshPasses.length - 1] : null;
	const latestFail =
		freshFails.length > 0 ? freshFails[freshFails.length - 1] : null;

	const hasFreshPass =
		lastEditAt > 0 ? freshPasses.length > 0 : latestPass !== null;
	const stalePass = hasEdits && anyPass && !hasFreshPass;

	let summary = "no verification commands recorded";
	if (latestPass) {
		summary = `PASS: \`${latestPass.cmd}\` (exit ${latestPass.exitCode}${latestPass.summary ? `, ${latestPass.summary}` : ""})`;
	} else if (latestFail) {
		summary = `FAIL: \`${latestFail.cmd}\` (exit ${latestFail.exitCode}${latestFail.summary ? `, ${latestFail.summary}` : ""})`;
	} else if (stalePass && latestRun) {
		summary = `STALE: last pass \`${latestRun.cmd}\` ran before the latest code edit`;
	}

	return {
		hasEdits,
		lastEditAt,
		hasFreshPass,
		stalePass,
		freshRuns,
		latestRun,
		latestPass,
		latestFail,
		runsCount: runs.length,
		summary,
	};
}

export function formatEvidenceForReviewer(session) {
	const runs = Array.isArray(session?.evidenceRuns) ? session.evidenceRuns : [];
	if (runs.length === 0)
		return "(none recorded — no verification command executed)";
	const lastEditAt =
		typeof session?.lastEditAt === "number" ? session.lastEditAt : 0;
	return runs
		.slice(-6)
		.map((r) => {
			const fresh = r.ts >= lastEditAt ? "fresh" : "stale";
			const status = r.ok ? "PASS" : `FAIL(${r.exitCode})`;
			const tail = r.summary ? ` — ${r.summary}` : "";
			return `- [${status}, ${fresh}, ${r.harness || "unknown"}] \`${r.cmd}\`${tail}`;
		})
		.join("\n");
}
