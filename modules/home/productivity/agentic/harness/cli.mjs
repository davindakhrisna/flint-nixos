#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { queryBlastRadius } from "./blast-radius.mjs";
import { runTrajectoryEvals } from "./evals.mjs";
import { analyzeTraceFeedback } from "./feedback.mjs";
import { shapeOutput } from "./output-shaper.mjs";
import { evaluatePostHook } from "./post-hook.mjs";
import { evaluatePreHook } from "./pre-hook.mjs";
import { runSpeculativeExecution } from "./speculate.mjs";
import {
	loadConfig,
	loadSession,
	logTrace,
	resolveSessionId,
	saveConfig,
	saveSession,
} from "./state.mjs";
import { evaluateStopHook } from "./stop-hook.mjs";
import { listTools, pruneTools, runTool, saveTool } from "./tools.mjs";

function readStdin() {
	try {
		return fs.readFileSync(0, "utf8");
	} catch {
		return "";
	}
}

function readJsonStdin() {
	const raw = readStdin().trim();
	if (!raw) return {};
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

function writeJson(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function handleShapedRun(args) {
	const sepIdx = args.indexOf("--");
	const cmdParts = sepIdx >= 0 ? args.slice(sepIdx + 1) : args;
	const cmd = cmdParts.join(" ").trim();
	if (!cmd) {
		console.error("Usage: flint-harness run -- '<command>'");
		process.exit(2);
	}
	const cfg = loadConfig();
	const res = spawnSync("bash", ["-c", cmd], {
		cwd: process.cwd(),
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	const combined = [res.stdout, res.stderr].filter(Boolean).join("");
	if (combined) {
		const shaped = shapeOutput(combined, {
			cwd: process.cwd(),
			maxLines: cfg.outputMaxLines,
			maxChars: cfg.outputMaxChars,
		});
		logTrace({
			phase: "shaped-run",
			rawBytes: shaped.rawBytes,
			shapedBytes: shaped.shapedBytes,
			truncated: shaped.truncated,
			exitCode: res.status ?? 0,
		});
		process.stdout.write(`${shaped.text}\n`);
	}
	process.exit(res.status ?? (res.signal ? 128 : 0));
}

const FLINT_GUIDE = [
	"Flint Harness — Human Intervention & Workflow Guide",
	"",
	"1. First-time setup after `nh os switch`:",
	"   Run `update-ai-tools && update-harness-tools` once manually if you don't want to wait for the daily timer (installs rtk, tokensave, opencode, skills).",
	"",
	"2. 1-click Yes/No confirmation prompts:",
	"   - Spawning subagents or creating new `.md` files (force_ask).",
	"   - First coding turn in a new conversation for verification loop on/off (set default globally via `/verify-loop on` or `flint-harness loop on`; toggle this conversation interactively via `/flint-reviewer`).",
	"   - When a repo lacks a test suite or feature map (`.tmp/FEATURE_MAP.md`, gitignored).",
	"",
	"3. On-demand token-costly triggers:",
	"   - `/speculate <N> <task>` — Best-of-N parallel git worktrees for hard tasks or when offered by Doom-Loop Breaker.",
	"   - `/harness-eval --llm` — LLM transcript replay for failed fixtures (deterministic eval runs 0-token in `./scripts/check.sh`).",
	"",
	"4. Periodic review:",
	"   - `/harness-feedback` (or `--analyze`) — review recorded failure traces and proposed guardrails.",
	"",
	"5. Per-ecosystem config:",
	"   - Add MCP servers: `~/.config/flint-harness/mcp-servers.json` (shared by AGY & OpenCode), project `.mcp.json`/`.flint-harness/mcp-servers.json`, or `FLINT_HARNESS_MCP_SERVERS` (inline JSON or file path).",
	"   - Optional project smoke checks: `.flint-verify.json` at repo root.",
	"   - Commands: `/flint`, `/verify-loop`, `/flint-reviewer`, `/speculate`, `/blast-radius`, `/harness-eval`, `/harness-feedback`.",
].join("\n");

function handleLoopCommand(args) {
	let sessionArg = "";
	const rest = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--session" && i + 1 < args.length) {
			sessionArg = args[++i];
		} else {
			rest.push(args[i]);
		}
	}
	const sessionId = sessionArg
		? /^[a-f0-9]{16}$/.test(sessionArg)
			? sessionArg
			: resolveSessionId(sessionArg, process.cwd())
		: "";
	const action = (rest[0] ?? "status").toLowerCase();
	if (action === "status") {
		const cfg = loadConfig();
		const out = { globalVerifyLoop: cfg.verifyLoop, maxRounds: cfg.maxRounds };
		if (sessionId) {
			const sess = loadSession(sessionId);
			out.sessionId = sess.id;
			out.sessionLoopEnabled = sess.loopEnabled;
			out.rounds = sess.rounds;
			out.lastStop = sess.lastStop ?? null;
		}
		writeJson(out);
		return;
	}
	if (!["on", "off", "ask"].includes(action)) {
		console.error(
			"Usage: flint-harness loop [--session <id>] <on|off|ask|status>",
		);
		process.exit(2);
	}
	if (sessionId) {
		const sess = loadSession(sessionId);
		sess.loopEnabled = action === "on" ? true : action === "off" ? false : null;
		sess.loopPrompted = action !== "ask";
		saveSession(sess);
		writeJson({ sessionId: sess.id, loopEnabled: sess.loopEnabled });
		return;
	}
	const updated = saveConfig({ verifyLoop: action });
	writeJson({ globalVerifyLoop: updated.verifyLoop });
}

async function handleSpeculateCommand(args) {
	let branches = 2;
	let harness = "agy";
	let model = "";
	let provider = "";
	let applyWinner = true;
	const promptParts = [];

	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if ((a === "-n" || a === "--branches") && args[i + 1]) {
			branches = Number(args[++i]);
		} else if (a === "--harness" && args[i + 1]) {
			harness = args[++i];
		} else if (a === "--model" && args[i + 1]) {
			model = args[++i];
		} else if (a === "--provider" && args[i + 1]) {
			provider = args[++i];
		} else if (a === "--no-apply") {
			applyWinner = false;
		} else {
			promptParts.push(a);
		}
	}
	const prompt = promptParts.join(" ").trim();
	if (!prompt) {
		console.error(
			'Usage: flint-harness speculate [-n 2..4] [--harness agy|opencode] [--model <m>] "<prompt>"',
		);
		process.exit(2);
	}
	const result = await runSpeculativeExecution({
		cwd: process.cwd(),
		prompt,
		branches,
		harness,
		model,
		provider,
		applyWinner,
	});
	writeJson(result);
}

function handleToolCommand(args) {
	const sub = args[0] ?? "list";
	const cwd = process.cwd();
	if (sub === "list") {
		writeJson(listTools(cwd));
		return;
	}
	if (sub === "prune") {
		writeJson(pruneTools(cwd));
		return;
	}
	if (sub === "run") {
		const name = args[1];
		if (!name) {
			console.error("Usage: flint-harness tool run <name> [args...]");
			process.exit(2);
		}
		const out = runTool(cwd, name, args.slice(2));
		process.stdout.write(shapeOutput(out, { cwd }).text);
		return;
	}
	if (sub === "save") {
		const name = args[1];
		const runtime = args[2] ?? "node";
		const desc = args.slice(3).join(" ");
		const code = readStdin();
		if (!name || !code.trim()) {
			console.error(
				"Usage: flint-harness tool save <name> [node|python|bash] [desc] < script",
			);
			process.exit(2);
		}
		writeJson(saveTool(cwd, name, code, desc, runtime));
		return;
	}
	console.error("Usage: flint-harness tool <list|save|run|prune>");
	process.exit(2);
}

async function main() {
	const [cmd, ...args] = process.argv.slice(2);

	if (cmd === "run") {
		handleShapedRun(args);
		return;
	}

	if (cmd === "agy-pre") {
		const payload = readJsonStdin();
		const res = evaluatePreHook(payload, { harness: "agy" });
		writeJson(res);
		return;
	}

	if (cmd === "agy-post") {
		const payload = readJsonStdin();
		const res = await evaluatePostHook(payload);
		if (!res.ok && res.message) {
			writeJson({ overwriteResult: res.message });
		} else if (Array.isArray(res.notes) && res.notes.length > 0) {
			writeJson({
				overwriteResult: `Edit verified.\n\n${res.notes.join("\n")}`,
			});
		} else {
			writeJson({});
		}
		return;
	}

	if (cmd === "agy-stop") {
		const payload = readJsonStdin();
		const res = evaluateStopHook({ ...payload, harness: "agy" });
		if (res.decision === "continue") {
			writeJson({ decision: "continue", reason: res.reason });
		} else {
			writeJson({});
		}
		return;
	}

	if (cmd === "opencode-pre") {
		const payload = readJsonStdin();
		writeJson(evaluatePreHook(payload, { harness: "opencode" }));
		return;
	}

	if (cmd === "opencode-post") {
		const payload = readJsonStdin();
		writeJson(await evaluatePostHook(payload));
		return;
	}

	if (cmd === "opencode-stop") {
		const payload = readJsonStdin();
		writeJson(evaluateStopHook({ ...payload, harness: "opencode" }));
		return;
	}

	if (cmd === "session-id") {
		const raw = args[0] ?? "";
		process.stdout.write(`${resolveSessionId(raw, process.cwd())}\n`);
		return;
	}

	if (cmd === "loop") {
		handleLoopCommand(args);
		return;
	}

	if (cmd === "blast-radius") {
		const target = args[0];
		if (!target) {
			console.error("Usage: flint-harness blast-radius <file>");
			process.exit(2);
		}
		writeJson(queryBlastRadius(process.cwd(), target));
		return;
	}

	if (cmd === "tool") {
		handleToolCommand(args);
		return;
	}

	if (cmd === "speculate") {
		await handleSpeculateCommand(args);
		return;
	}

	if (cmd === "shape") {
		const cfg = loadConfig();
		const shaped = shapeOutput(readStdin(), {
			cwd: process.cwd(),
			maxLines: cfg.outputMaxLines,
			maxChars: cfg.outputMaxChars,
		});
		writeJson(shaped);
		return;
	}

	if (cmd === "eval") {
		const llm = args.includes("--llm");
		const strictCaptured = args.includes("--strict-captured");
		const harnessIdx = args.indexOf("--harness");
		const harness = harnessIdx >= 0 ? args[harnessIdx + 1] : "agy";
		const modelIdx = args.indexOf("--model");
		const model = modelIdx >= 0 ? args[modelIdx + 1] : "";
		const res = await runTrajectoryEvals({
			llm,
			strictCaptured,
			harness,
			model,
		});
		for (const c of res.cases) {
			const mark = c.ok ? "PASS" : "FAIL";
			console.log(`[${mark}] ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
		}
		for (const d of res.capturedDrifts ?? []) {
			console.log(
				`[DRIFT] captured:${d.file} (${d.expected} -> ${d.actual}: ${d.key})`,
			);
		}
		console.log(
			`Trajectory evals: ${res.passed}/${res.total} passed (captured: ${res.capturedReplayed}, drifts: ${(res.capturedDrifts ?? []).length}, llm-replayed: ${res.llmReplayed})`,
		);
		if (!res.ok) process.exit(1);
		return;
	}

	if (cmd === "feedback") {
		const analyze = args.includes("--analyze");
		const harnessIdx = args.indexOf("--harness");
		const harness = harnessIdx >= 0 ? args[harnessIdx + 1] : "agy";
		const modelIdx = args.indexOf("--model");
		const model = modelIdx >= 0 ? args[modelIdx + 1] : "";
		const report = analyzeTraceFeedback({ analyze, harness, model });
		writeJson(report);
		return;
	}

	if (cmd === "guide") {
		process.stdout.write(`${FLINT_GUIDE}\n`);
		return;
	}

	console.error(
		"Usage: flint-harness <run|loop|guide|blast-radius|tool|speculate|eval|feedback|shape|agy-pre|agy-post|agy-stop|opencode-pre|opencode-post|opencode-stop>",
	);
	process.exit(2);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
