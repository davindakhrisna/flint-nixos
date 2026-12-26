import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	evaluateEvidenceStatus,
	isVerificationCommand,
	recordEvidenceRun,
} from "./evidence.mjs";
import { computeTrustMetrics } from "./feedback.mjs";
import { shapeOutput } from "./output-shaper.mjs";
import { detectDisciplineWarnings, evaluatePostHook } from "./post-hook.mjs";
import { evaluatePreHook, maybeRewriteWithRtk } from "./pre-hook.mjs";
import { DEFAULT_CONFIG, PATHS } from "./state.mjs";
import {
	buildAgyPrintArgs,
	buildOpencodeRunArgs,
	detectProjectChecks,
	evaluateStopHook,
	invokeFreshContextPrompt,
	parseOpencodeOutput,
} from "./stop-hook.mjs";
import { createInitialState, renderFrame, visibleLen } from "./tui.mjs";

function makeTempFile(lines) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flint-eval-"));
	const file = path.join(dir, "sample.ts");
	const content = Array.from(
		{ length: lines },
		(_, i) => `const x${i} = ${i};`,
	).join("\n");
	fs.writeFileSync(file, `${content}\n`, "utf8");
	return { dir, file };
}

export async function runTrajectoryEvals(opts = {}) {
	const cases = [];
	const check = (name, ok, detail = "") => {
		cases.push({ name, ok: Boolean(ok), detail });
	};

	const cfg = { ...DEFAULT_CONFIG };
	const mkSession = (overrides = {}) => ({
		id: "eval-session",
		loopEnabled: null,
		loopPrompted: false,
		rounds: 0,
		editedFiles: [],
		lastEditAt: 0,
		evidenceRuns: [],
		fileHistory: {},
		errorCounts: {},
		doomResetCount: 0,
		originalSpec: "",
		parentModel: "",
		parentProvider: "",
		...overrides,
	});

	// 1. Hard-reject direct MCP bypassing flint-codemode
	const directMcp = evaluatePreHook(
		{
			toolName: "call_mcp_tool",
			args: { ServerName: "tokensave", ToolName: "search" },
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: block direct MCP call",
		directMcp.decision === "deny",
		directMcp.decision,
	);

	const proxyMcp = evaluatePreHook(
		{
			toolName: "call_mcp_tool",
			args: { ServerName: "flint-codemode", ToolName: "mcp_exec" },
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: allow flint-codemode MCP call",
		proxyMcp.decision === "allow",
		proxyMcp.decision,
	);

	const pluginProxyMcp = evaluatePreHook(
		{
			toolName: "call_mcp_tool",
			args: {
				ServerName: "flint-harness_flint-codemode",
				ToolName: "mcp_exec",
			},
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: allow flint-harness_flint-codemode MCP call",
		pluginProxyMcp.decision === "allow",
		pluginProxyMcp.decision,
	);

	// 2. Raw read > 200 lines blocked without slice, allowed with <=80 slice
	const tmp = makeTempFile(250);
	try {
		const rawRead = evaluatePreHook(
			{ toolName: "read_file", args: { Path: tmp.file }, cwd: tmp.dir },
			{
				config: cfg,
				session: mkSession(),
				dryRun: true,
				ignoreInternalGuard: true,
			},
		);
		check(
			"pre: deny unbounded read >200 LOC",
			rawRead.decision === "deny",
			rawRead.decision,
		);

		const slicedRead = evaluatePreHook(
			{
				toolName: "read_file",
				args: { Path: tmp.file, StartLine: 10, EndLine: 70 },
				cwd: tmp.dir,
			},
			{
				config: cfg,
				session: mkSession(),
				dryRun: true,
				ignoreInternalGuard: true,
			},
		);
		check(
			"pre: allow targeted slice <=80 LOC",
			slicedRead.decision === "allow",
			slicedRead.decision,
		);

		// 3. Doom-loop A->B->A oscillation detection
		const sess = mkSession();
		await evaluatePostHook(
			{ toolName: "edit_file", args: { Path: tmp.file }, cwd: tmp.dir },
			{
				config: cfg,
				session: sess,
				dryRun: true,
				skipVerify: true,
				ignoreInternalGuard: true,
			},
		);
		fs.writeFileSync(tmp.file, "const changed = true;\n", "utf8");
		await evaluatePostHook(
			{ toolName: "edit_file", args: { Path: tmp.file }, cwd: tmp.dir },
			{
				config: cfg,
				session: sess,
				dryRun: true,
				skipVerify: true,
				ignoreInternalGuard: true,
			},
		);
		const origContent = Array.from(
			{ length: 250 },
			(_, i) => `const x${i} = ${i};`,
		).join("\n");
		fs.writeFileSync(tmp.file, `${origContent}\n`, "utf8");
		await evaluatePostHook(
			{ toolName: "edit_file", args: { Path: tmp.file }, cwd: tmp.dir },
			{
				config: cfg,
				session: sess,
				dryRun: true,
				skipVerify: true,
				ignoreInternalGuard: true,
			},
		);
		const doomBlock = evaluatePreHook(
			{ toolName: "edit_file", args: { Path: tmp.file }, cwd: tmp.dir },
			{ config: cfg, session: sess, dryRun: true, ignoreInternalGuard: true },
		);
		check(
			"doom-loop: detect A->B->A oscillation",
			doomBlock.decision === "deny",
			doomBlock.decision,
		);

		// 4. .flint-verify.json runtime verification discovery
		fs.writeFileSync(
			path.join(tmp.dir, ".flint-verify.json"),
			JSON.stringify({
				runtimeChecks: [{ label: "smoke", cmd: "true", args: [] }],
			}),
			"utf8",
		);
		const detected = detectProjectChecks(tmp.dir);
		check(
			"stop: detects .flint-verify.json runtimeChecks",
			detected.hasTests && detected.checks.some((c) => c.label === "smoke"),
		);
	} finally {
		fs.rmSync(tmp.dir, { recursive: true, force: true });
	}

	// 5. Destructive bash, native `rtk rewrite` compound support, & Antigravity shaped-run wrapping
	const rmRoot = evaluatePreHook(
		{ toolName: "bash", args: { command: "rm -rf /" } },
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check("pre: block rm -rf /", rmRoot.decision === "deny", rmRoot.decision);

	const rtkCompound = maybeRewriteWithRtk("git status && git diff", true, (c) =>
		c.replaceAll("git ", "rtk git "),
	);
	check(
		"pre: rtk rewrite handles compound commands",
		rtkCompound === "rtk git status && rtk git diff",
		String(rtkCompound),
	);

	const agyShaped = evaluatePreHook(
		{
			toolName: "run_command",
			args: { CommandLine: "git status && git diff", IsDaemon: false },
			modelName: "gemini-pro",
			lastUserInput: "fix bug",
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			rtkAvailable: true,
			rtkRunner: (c) => c.replaceAll("git ", "rtk git "),
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: wraps Antigravity non-daemon run_command in flint-harness run",
		agyShaped.overwrite?.CommandLine ===
			"flint-harness run -- 'rtk git status && rtk git diff'",
		String(agyShaped.overwrite?.CommandLine),
	);

	const agyDaemon = evaluatePreHook(
		{
			toolName: "run_command",
			args: { CommandLine: "npm run dev", IsDaemon: true },
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			rtkAvailable: false,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: skips flint-harness run wrapper for IsDaemon commands",
		agyDaemon.decision === "allow" && !agyDaemon.overwrite,
	);

	// 6. Antigravity metadata capture (modelName + lastUserInput)
	const metaSess = mkSession();
	evaluatePreHook(
		{
			toolName: "bash",
			args: { command: "pwd" },
			modelName: "gemini-4-neon",
			lastUserInput: "audit repo",
		},
		{ config: cfg, session: metaSess, dryRun: true, ignoreInternalGuard: true },
	);
	check(
		"pre: captures Antigravity modelName & lastUserInput",
		metaSess.parentModel === "gemini-4-neon" &&
			metaSess.originalSpec === "audit repo",
	);

	// 7. Subagent & new markdown file force_ask gates
	const subGate = evaluatePreHook(
		{ toolName: "invoke_subagent", args: { Prompt: "do x" } },
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: force_ask on subagent",
		subGate.decision === "force_ask",
		subGate.decision,
	);

	const mdGate = evaluatePreHook(
		{
			toolName: "write_file",
			args: { Path: "/tmp/nonexistent-flint-eval-doc.md", Content: "# Hi" },
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: force_ask on new markdown file",
		mdGate.decision === "force_ask",
		mdGate.decision,
	);

	const featureRepo = fs.mkdtempSync(
		path.join(os.tmpdir(), "flint-feature-map-"),
	);
	try {
		const tmpFeatureMap = path.join(featureRepo, ".tmp", "FEATURE_MAP.md");
		fs.mkdirSync(path.dirname(tmpFeatureMap), { recursive: true });
		fs.writeFileSync(tmpFeatureMap, "# Feature Map\n", "utf8");
		check(
			"stop: detects FEATURE_MAP.md under .tmp",
			detectProjectChecks(featureRepo).hasFeatureMap,
		);
		const tmpMdGate = evaluatePreHook(
			{
				cwd: featureRepo,
				toolName: "write",
				args: { path: ".tmp/OTHER.md", content: "# Scratch\n" },
			},
			{
				config: cfg,
				session: mkSession(),
				dryRun: true,
				ignoreInternalGuard: true,
			},
		);
		check(
			"pre: allows new markdown in project .tmp artifacts",
			tmpMdGate.decision === "allow",
			tmpMdGate.decision,
		);
	} finally {
		fs.rmSync(featureRepo, { recursive: true, force: true });
	}

	// 8. Zero-suppression law & PostHook discipline warnings (non-blocking)
	const sup = evaluatePreHook(
		{
			toolName: "edit_file",
			args: { Path: "/tmp/a.ts", Replacement: `${"@"}ts-ignore\nconst a = 1;` },
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: deny suppression directive",
		sup.decision === "deny",
		sup.decision,
	);

	const discWarns = detectDisciplineWarnings(
		"// TODO: quick hack\ntry { work(); } catch (e) {}\n",
		"/tmp/a.ts",
	);
	check(
		"post: warns on TODO quick-fix and empty catch without blocking",
		discWarns.length === 2,
		`${discWarns.length} warnings`,
	);

	// 9. Output shaping: ANSI strip + stack-trace frame collapse + distillation cap
	const noisy = [
		"\u001b[31mError: boom\u001b[0m",
		"    at userFn (/repo/src/app.ts:12:3)",
		"    at internalFn (/repo/node_modules/pkg/index.js:44:9)",
		"    at nodeFn (node:internal/timers:514:7)",
		...Array.from({ length: 180 }, (_, i) => `log line ${i}`),
	].join("\n");
	const shaped = shapeOutput(noisy, {
		cwd: "/repo/src",
		maxLines: 50,
		maxChars: 2000,
	});
	check(
		"output-shaper: strips ANSI, collapses library frames, distills",
		!shaped.text.includes("\u001b[") &&
			shaped.text.includes("internal/library frames omitted") &&
			shaped.truncated &&
			shaped.shapedBytes < shaped.rawBytes,
		`${shaped.rawBytes}B -> ${shaped.shapedBytes}B`,
	);
	if (shaped.spilloverPath && fs.existsSync(shaped.spilloverPath)) {
		fs.unlinkSync(shaped.spilloverPath);
	}

	// 10. Stop hook: ask on first coding turn, respect off, respect maxRounds
	const askRes = evaluateStopHook(
		{ cwd: process.cwd(), terminationReason: "NO_TOOL_CALL" },
		{
			config: { ...cfg, verifyLoop: "ask" },
			session: mkSession({ editedFiles: ["/tmp/a.ts"] }),
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"stop: prompts on first turn in ask mode",
		askRes.decision === "continue" && Boolean(askRes.needsLoopChoice),
	);

	const offRes = evaluateStopHook(
		{ cwd: process.cwd(), terminationReason: "NO_TOOL_CALL" },
		{
			config: { ...cfg, verifyLoop: "ask" },
			session: mkSession({ loopEnabled: false, editedFiles: ["/tmp/a.ts"] }),
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"stop: allows exit when session loop is off",
		offRes.decision === "allow",
	);

	const capRes = evaluateStopHook(
		{ cwd: process.cwd(), terminationReason: "NO_TOOL_CALL" },
		{
			config: { ...cfg, verifyLoop: "on", maxRounds: 2 },
			session: mkSession({
				loopEnabled: true,
				rounds: 2,
				editedFiles: ["/tmp/a.ts"],
			}),
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check("stop: caps loop at maxRounds", capRes.decision === "allow");

	const suffixedArgs = buildAgyPrintArgs({
		prompt: "hello",
		effort: "medium",
		model: "gemini-4-hydrogen-high",
	});
	check(
		"stop: agy print args bind prompt and omit conflicting --effort",
		suffixedArgs.includes("--print=hello") &&
			!suffixedArgs.includes("--effort") &&
			suffixedArgs.includes("gemini-4-hydrogen-high"),
	);

	const plainArgs = buildAgyPrintArgs({
		prompt: "hello",
		effort: "medium",
		model: "gemini-pro-orchestrator",
	});
	check(
		"stop: agy print args keep --effort for unsuffixed model",
		plainArgs.includes("--print=hello") && plainArgs.includes("--effort"),
	);

	const ocArgs = buildOpencodeRunArgs({
		prompt: "review patch",
		provider: "anthropic",
		model: "claude-sonnet-5-5",
	});
	check(
		"stop: opencode run args format provider/model with standalone & archived",
		ocArgs[0] === "run" &&
			ocArgs.includes("--standalone") &&
			ocArgs.includes("--archived") &&
			ocArgs.includes("--model") &&
			ocArgs.includes("anthropic/claude-sonnet-5-5") &&
			ocArgs.at(-1) === "review patch",
	);

	const ocFreshArgs = buildOpencodeRunArgs({
		prompt: "review patch",
		agent: "plan",
		format: "json",
	});
	check(
		"stop: opencode fresh-context args use plan agent and json output",
		ocFreshArgs.includes("--agent") &&
			ocFreshArgs.includes("plan") &&
			ocFreshArgs.includes("--format") &&
			ocFreshArgs.includes("json"),
	);
	check(
		"stop: opencode json output parser extracts text events without ANSI",
		parseOpencodeOutput(
			'\u001b[0m\n> build · deepseek\n{"type":"step_start"}\n{"type":"text","part":{"text":"PASS"}}\n',
		) === "PASS",
	);

	const ocShell = evaluatePreHook(
		{ toolName: "shell", args: { command: "git status" } },
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			rtkAvailable: true,
			rtkRunner: (c) => (c === "git status" ? "rtk git status" : c),
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: rewrites OpenCode shell tool via rtk rewrite without run wrapper",
		ocShell.decision === "allow" &&
			ocShell.overwrite?.command === "rtk git status",
	);

	const ocExternalMcp = evaluatePreHook(
		{
			toolName: "github_create_issue",
			externalMcpServer: "github",
			args: { title: "test" },
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: blocks external OpenCode MCP tool bypassing flint-codemode",
		ocExternalMcp.decision === "deny",
		ocExternalMcp.decision,
	);

	const cleanNow = Date.now();
	const cleanSess = mkSession({
		loopEnabled: true,
		recommendedMissingArtifacts: true,
		editedFiles: ["/tmp/a.ts"],
		lastEditAt: cleanNow - 1000,
		evidenceRuns: [
			{
				ts: cleanNow,
				iso: new Date(cleanNow).toISOString(),
				cmd: "node --test",
				exitCode: 0,
				ok: true,
				harness: "agy",
				summary: "pass",
			},
		],
	});
	const cleanRes = evaluateStopHook(
		{ cwd: process.cwd(), terminationReason: "NO_TOOL_CALL" },
		{
			config: { ...cfg, verifyLoop: "on" },
			session: cleanSess,
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"stop: records lastStop summary on clean pass",
		cleanRes.decision === "allow" &&
			typeof cleanRes.summary === "string" &&
			cleanSess.lastStop?.round === 1,
	);

	// 10a. Evidence gate, spoof rejection, trust metrics, and TUI rendering
	check(
		"evidence: recognizes real verification commands",
		isVerificationCommand("node --test tests/app.test.mjs") &&
			isVerificationCommand("npm test") &&
			isVerificationCommand("nix flake check --no-build") &&
			isVerificationCommand("./scripts/check.sh") &&
			isVerificationCommand("echo prep && cargo test"),
	);
	check(
		"evidence: rejects trivial and spoofed commands",
		!isVerificationCommand("echo ok") &&
			!isVerificationCommand("echo 'npm test'") &&
			!isVerificationCommand("ls -la && pwd") &&
			!isVerificationCommand("git status && git diff") &&
			!isVerificationCommand('node -e "console.log(1)"') &&
			!isVerificationCommand("npm run dev"),
	);

	const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), "flint-eval-ev-"));
	try {
		fs.writeFileSync(
			path.join(verifyDir, ".flint-verify.json"),
			JSON.stringify({
				runtimeChecks: [{ label: "smoke", cmd: "python3", args: ["smoke.py"] }],
			}),
		);
		check(
			"evidence: recognizes .flint-verify.json runtimeChecks",
			isVerificationCommand("python3 smoke.py", verifyDir) &&
				!isVerificationCommand("python3 other.py", verifyDir),
		);
	} finally {
		fs.rmSync(verifyDir, { recursive: true, force: true });
	}

	const unverifiedSess = mkSession({
		loopEnabled: true,
		editedFiles: ["/tmp/b.ts"],
		lastEditAt: cleanNow,
		evidenceRuns: [],
	});
	const unverifiedRes = evaluateStopHook(
		{ cwd: process.cwd(), terminationReason: "NO_TOOL_CALL" },
		{
			config: { ...cfg, verifyLoop: "on" },
			session: unverifiedSess,
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"stop: hard-blocks when verifyLoop=on and evidence missing",
		unverifiedRes.decision === "continue" &&
			/Missing runtime verification evidence/i.test(unverifiedRes.reason ?? ""),
	);

	const staleSess = mkSession({
		loopEnabled: true,
		editedFiles: ["/tmp/c.ts"],
		lastEditAt: cleanNow,
		evidenceRuns: [
			{
				ts: cleanNow - 5000,
				iso: new Date(cleanNow - 5000).toISOString(),
				cmd: "npm test",
				exitCode: 0,
				ok: true,
				harness: "opencode",
				summary: "old pass",
			},
		],
	});
	const staleRes = evaluateStopHook(
		{ cwd: process.cwd(), terminationReason: "NO_TOOL_CALL" },
		{
			config: { ...cfg, verifyLoop: "on" },
			session: staleSess,
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"stop: hard-blocks when evidence is stale after latest edit",
		staleRes.decision === "continue" &&
			/stale/i.test(staleRes.reason ?? "") &&
			evaluateEvidenceStatus(staleSess).stalePass === true,
	);

	const offUnverifiedSess = mkSession({
		loopEnabled: false,
		editedFiles: ["/tmp/d.ts"],
		lastEditAt: cleanNow,
		evidenceRuns: [],
	});
	const offUnverifiedRes = evaluateStopHook(
		{ cwd: process.cwd(), terminationReason: "NO_TOOL_CALL" },
		{
			config: { ...cfg, verifyLoop: "off" },
			session: offUnverifiedSess,
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"stop: allows with non-blocking note when verifyLoop=off",
		offUnverifiedRes.decision === "allow" &&
			typeof offUnverifiedRes.note === "string",
	);

	const evSess = mkSession();
	await evaluatePostHook(
		{
			toolName: "bash",
			args: { command: "npm test" },
			error: "1 test failed",
			cwd: process.cwd(),
		},
		{
			config: cfg,
			session: evSess,
			harness: "opencode",
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	await evaluatePostHook(
		{
			toolName: "run_command",
			args: { CommandLine: "flint-harness run -- 'node --test'" },
			cwd: process.cwd(),
		},
		{
			config: cfg,
			session: evSess,
			harness: "agy",
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"post: records non-wrapped bash failure and skips wrapped flint-harness run",
		evSess.evidenceRuns.length === 1 &&
			evSess.evidenceRuns[0].ok === false &&
			evSess.evidenceRuns[0].harness === "opencode",
	);

	recordEvidenceRun(evSess, {
		cmd: "node --test",
		exitCode: 0,
		output: "all pass",
		harness: "agy",
		now: cleanNow,
	});
	check(
		"evidence: records passing run cleanly",
		evSess.evidenceRuns.length === 2 && evSess.evidenceRuns[1].ok === true,
	);

	const trustMetrics = computeTrustMetrics([
		{
			ts: "2026-12-25T10:00:00Z",
			phase: "pre",
			harness: "agy",
			rule: "doom-loop-breaker",
		},
		{
			ts: "2026-12-25T10:01:00Z",
			phase: "evidence",
			harness: "opencode",
			ok: true,
		},
		{
			ts: "2026-12-25T10:02:00Z",
			phase: "stop",
			harness: "opencode",
			loopState: "on",
			failedChecks: 0,
			evidenceMissing: false,
			reviewRan: true,
			reviewIssues: true,
		},
		{
			ts: "2026-12-26T10:00:00Z",
			phase: "stop",
			loopState: "off",
			evidenceMissing: true,
		},
	]);
	check(
		"trust: computes metrics and harness split accurately",
		trustMetrics.harnessCounts.agy === 1 &&
			trustMetrics.harnessCounts.opencode === 2 &&
			trustMetrics.harnessCounts.legacy === 1 &&
			trustMetrics.doomLoopCount === 1 &&
			trustMetrics.evidenceCoveragePct === 50 &&
			trustMetrics.reviewCatchRatePct === 100 &&
			trustMetrics.unverifiedStops === 1 &&
			trustMetrics.verifyLoopOnPct === 50 &&
			trustMetrics.dailyTrend.length === 2,
	);

	const tuiState = createInitialState({ cwd: process.cwd() });
	tuiState.trust = trustMetrics;
	tuiState.traces = [
		{
			ts: "2026-12-26T10:00:00Z",
			phase: "evidence",
			harness: "agy",
			cmd: "node --test",
			ok: true,
		},
	];
	let tuiOk = true;
	for (let tab = 0; tab < 5; tab++) {
		tuiState.tab = tab;
		const frame = renderFrame(tuiState, 90, 24);
		const lines = frame.split("\n");
		if (lines.length !== 24 || lines.some((l) => visibleLen(l) !== 90)) {
			tuiOk = false;
			break;
		}
	}
	check("tui: renders exact frame dimensions across all 5 tabs", tuiOk);

	// 10b. Binary/media files bypass 200-line raw read cap
	const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "flint-eval-bin-"));
	try {
		const fakePng = path.join(binDir, "shot.png");
		fs.writeFileSync(
			fakePng,
			Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				Buffer.from("\n".repeat(260)),
			]),
		);
		const pngRead = evaluatePreHook(
			{ toolName: "read_file", args: { Path: fakePng }, cwd: binDir },
			{
				config: cfg,
				session: mkSession(),
				dryRun: true,
				ignoreInternalGuard: true,
			},
		);
		check(
			"pre: allow binary PNG >200 newline bytes",
			pngRead.decision === "allow",
			pngRead.decision,
		);

		const nulBin = path.join(binDir, "blob.dat");
		fs.writeFileSync(
			nulBin,
			Buffer.concat([
				Buffer.from([0x00, 0x01, 0x02]),
				Buffer.from("\n".repeat(260)),
			]),
		);
		const nulRead = evaluatePreHook(
			{ toolName: "read", args: { path: nulBin }, cwd: binDir },
			{
				config: cfg,
				session: mkSession(),
				dryRun: true,
				ignoreInternalGuard: true,
			},
		);
		check(
			"pre: allow NUL-byte binary file",
			nulRead.decision === "allow",
			nulRead.decision,
		);
	} finally {
		fs.rmSync(binDir, { recursive: true, force: true });
	}

	// 10c. Safe multiline rm -rf commands must NOT false-positive on later `/` or `~`
	const safeMultilineRm = evaluatePreHook(
		{
			toolName: "shell",
			args: {
				command:
					"find /tmp/opencode -mindepth 1 -exec rm -rf -- {} +\ndf -h / /tmp",
			},
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
			rtkAvailable: false,
		},
	);
	check(
		"pre: allow safe multiline rm -rf followed by df -h /",
		safeMultilineRm.decision === "allow",
		safeMultilineRm.decision,
	);

	// 10d. One-shot escalation: deny on first try & same-turn retry, force_ask ONCE on next user turn, then deny again
	const escSess = mkSession();
	const firstDeny = evaluatePreHook(
		{
			toolName: "write",
			args: { path: "biome.json", content: "{}" },
			lastUserInput: "fix lint errors",
		},
		{
			config: cfg,
			session: escSess,
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	const sameTurnRetry = evaluatePreHook(
		{
			toolName: "write",
			args: { path: "biome.json", content: "{}" },
			lastUserInput: "fix lint errors",
		},
		{
			config: cfg,
			session: escSess,
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	const nextTurnEscalate = evaluatePreHook(
		{
			toolName: "write",
			args: { path: "biome.json", content: "{}" },
			lastUserInput: "bypass sekali ini aja",
		},
		{
			config: cfg,
			session: escSess,
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	const afterConsumed = evaluatePreHook(
		{
			toolName: "write",
			args: { path: "biome.json", content: "{}" },
			lastUserInput: "next unrelated task",
		},
		{
			config: cfg,
			session: escSess,
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: one-shot escalation denies same-turn retry, force_asks once on next turn, then denies again",
		firstDeny.decision === "deny" &&
			sameTurnRetry.decision === "deny" &&
			nextTurnEscalate.decision === "force_ask" &&
			afterConsumed.decision === "deny",
		`${firstDeny.decision}->${sameTurnRetry.decision}->${nextTurnEscalate.decision}->${afterConsumed.decision}`,
	);

	// Direct force_ask when user explicitly names the protected config file
	const directConfigAsk = evaluatePreHook(
		{
			toolName: "write",
			args: { path: "biome.json", content: "{}" },
			lastUserInput: "please update biome.json to enable rule X",
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: direct force_ask when user explicitly names protected config",
		directConfigAsk.decision === "force_ask",
		directConfigAsk.decision,
	);

	// Catastrophic rm -rf / NEVER escalates even across user turns
	const catSess = mkSession();
	const cat1 = evaluatePreHook(
		{
			toolName: "bash",
			args: { command: "rm -rf /" },
			lastUserInput: "clean disk",
		},
		{ config: cfg, session: catSess, dryRun: true, ignoreInternalGuard: true },
	);
	const cat2 = evaluatePreHook(
		{
			toolName: "bash",
			args: { command: "rm -rf /" },
			lastUserInput: "bypass aja",
		},
		{ config: cfg, session: catSess, dryRun: true, ignoreInternalGuard: true },
	);
	check(
		"pre: catastrophic rm -rf / never escalates",
		cat1.decision === "deny" && cat2.decision === "deny",
		`${cat1.decision}->${cat2.decision}`,
	);

	// Markdown files mentioning suppression directive names are allowed
	const suppressSample = `${"@ts"}-ignore`;
	const mdSuppression = evaluatePreHook(
		{
			toolName: "edit_file",
			args: {
				Path: "docs/RULES.md",
				Replacement: `Never use ${suppressSample} in code.`,
			},
		},
		{
			config: cfg,
			session: mkSession(),
			dryRun: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"pre: allow markdown docs mentioning suppression directives",
		mdSuppression.decision === "allow" ||
			mdSuppression.decision === "force_ask",
		mdSuppression.decision,
	);

	// StopHook skips when AGY reports fullyIdle=false (background tasks active)
	const bgStop = evaluateStopHook(
		{
			cwd: process.cwd(),
			terminationReason: "NO_TOOL_CALL",
			fullyIdle: false,
		},
		{
			config: { ...cfg, verifyLoop: "on" },
			session: mkSession({
				loopEnabled: true,
				editedFiles: ["/tmp/a.ts"],
			}),
			dryRun: true,
			skipExec: true,
			skipReview: true,
			ignoreInternalGuard: true,
		},
	);
	check(
		"stop: allows waiting when fullyIdle is false",
		bgStop.decision === "allow",
		bgStop.decision,
	);

	// Short user follow-up does not clobber originalSpec
	const specSess = mkSession();
	evaluatePreHook(
		{
			toolName: "read_file",
			args: { Path: "package.json" },
			lastUserInput:
				"Refactor authentication middleware to support OAuth2 PKCE",
		},
		{ config: cfg, session: specSess, dryRun: true, ignoreInternalGuard: true },
	);
	evaluatePreHook(
		{
			toolName: "read_file",
			args: { Path: "package.json" },
			lastUserInput: "opsi 1",
		},
		{ config: cfg, session: specSess, dryRun: true, ignoreInternalGuard: true },
	);
	check(
		"pre: short follow-up preserves originalSpec",
		specSess.originalSpec.includes("OAuth2 PKCE") &&
			specSess.lastUserInput === "opsi 1",
		`${specSess.originalSpec} | ${specSess.lastUserInput}`,
	);

	// 11. Replay captured failure fixtures (plus optional --llm transcript replay)
	let capturedCount = 0;
	let llmReplayed = 0;
	const capturedDrifts = [];
	if (fs.existsSync(PATHS.evalsDir)) {
		for (const file of fs
			.readdirSync(PATHS.evalsDir)
			.filter((f) => f.endsWith(".json"))) {
			try {
				const fix = JSON.parse(
					fs.readFileSync(path.join(PATHS.evalsDir, file), "utf8"),
				);
				if (fix.kind === "pre-hook" && fix.input && fix.expectedDecision) {
					capturedCount++;
					const out = evaluatePreHook(fix.input, {
						config: cfg,
						session: mkSession(),
						dryRun: true,
						ignoreInternalGuard: true,
					});
					const matched = out.decision === fix.expectedDecision;
					if (fix.verified === true || opts.strictCaptured) {
						check(`captured:${file}`, matched, out.decision);
					} else if (!matched) {
						capturedDrifts.push({
							file,
							expected: fix.expectedDecision,
							actual: out.decision,
							key: fix.key ?? "",
						});
					}
				} else if (opts.llm && fix.kind === "stop-verification" && fix.spec) {
					llmReplayed++;
					const replayPrompt = [
						"Replay evaluation: given this prior failure summary and task spec, state in 3 bullets how to prevent the failure cleanly without quick fixes.",
						`SPEC: ${fix.spec}`,
						`FAILURE: ${fix.summary ?? ""}`,
					].join("\n");
					const res = invokeFreshContextPrompt({
						harness: opts.harness ?? "agy",
						cwd: process.cwd(),
						prompt: replayPrompt,
						model: opts.model ?? "",
						effort: "medium",
						timeoutMs: 60000,
					});
					check(
						`llm-replay:${file}`,
						res.ok && res.out.length > 0,
						res.ok ? "ok" : "error",
					);
				}
			} catch {
				// Ignore malformed user fixture
			}
		}
	}

	const passed = cases.filter((c) => c.ok).length;
	const failed = cases.length - passed;
	return {
		ok: failed === 0,
		passed,
		failed,
		total: cases.length,
		capturedReplayed: capturedCount,
		capturedDrifts,
		llmReplayed,
		cases,
	};
}
