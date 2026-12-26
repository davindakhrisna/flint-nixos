import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	evaluateEvidenceStatus,
	formatEvidenceForReviewer,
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

function execQuick(cmd, args, cwd, timeout = 90000, extraEnv = {}) {
	try {
		const stdout = execFileSync(cmd, args, {
			cwd,
			encoding: "utf8",
			timeout,
			env: { ...process.env, ...extraEnv },
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, out: stdout.trim() };
	} catch (err) {
		const e = err;
		const out = [e.stdout, e.stderr]
			.filter(Boolean)
			.map(String)
			.join("\n")
			.trim();
		return { ok: false, out: out || e.message || "command failed" };
	}
}

export function detectProjectChecks(cwd) {
	const checks = [];
	let hasTests = false;

	const hasFeatureMap =
		fs.existsSync(path.join(cwd, ".tmp", "FEATURE_MAP.md")) ||
		fs.existsSync(path.join(cwd, "FEATURE_MAP.md")) ||
		fs.existsSync(path.join(cwd, "docs", "feature-map.md"));

	// Optional repo-declared runtime / smoke verification checks
	const verifyConfigPath = path.join(cwd, ".flint-verify.json");
	if (fs.existsSync(verifyConfigPath)) {
		try {
			const verifyCfg = JSON.parse(fs.readFileSync(verifyConfigPath, "utf8"));
			const runtimeChecks = Array.isArray(verifyCfg.runtimeChecks)
				? verifyCfg.runtimeChecks
				: [];
			for (const rc of runtimeChecks) {
				if (rc && typeof rc.cmd === "string" && rc.cmd.trim()) {
					hasTests = true;
					checks.push({
						label: String(rc.label ?? `runtime:${rc.cmd}`),
						cmd: rc.cmd,
						args: Array.isArray(rc.args) ? rc.args.map(String) : [],
					});
				}
			}
		} catch {
			// Ignore malformed .flint-verify.json
		}
	}

	if (fs.existsSync(path.join(cwd, "package.json"))) {
		try {
			const pkg = JSON.parse(
				fs.readFileSync(path.join(cwd, "package.json"), "utf8"),
			);
			const scripts = pkg.scripts ?? {};
			if (scripts.typecheck) {
				checks.push({
					label: "typecheck",
					cmd: "npm",
					args: ["run", "typecheck"],
				});
			} else if (fs.existsSync(path.join(cwd, "tsconfig.json"))) {
				checks.push({ label: "tsc", cmd: "npx", args: ["tsc", "--noEmit"] });
			}
			if (scripts.lint) {
				checks.push({ label: "lint", cmd: "npm", args: ["run", "lint"] });
			}
			if (scripts.test && !String(scripts.test).includes("no test specified")) {
				hasTests = true;
				checks.push({ label: "test", cmd: "npm", args: ["test"] });
			}
			for (const runtimeScript of ["verify", "smoke", "e2e"]) {
				if (scripts[runtimeScript]) {
					hasTests = true;
					checks.push({
						label: `runtime:${runtimeScript}`,
						cmd: "npm",
						args: ["run", runtimeScript],
					});
				}
			}
		} catch {
			// Ignore malformed package.json
		}
	}

	if (fs.existsSync(path.join(cwd, "Cargo.toml"))) {
		checks.push({ label: "cargo-check", cmd: "cargo", args: ["check"] });
		if (fs.existsSync(path.join(cwd, "tests"))) {
			hasTests = true;
			checks.push({ label: "cargo-test", cmd: "cargo", args: ["test"] });
		}
	}

	if (fs.existsSync(path.join(cwd, "go.mod"))) {
		checks.push({ label: "go-vet", cmd: "go", args: ["vet", "./..."] });
		hasTests = true;
		checks.push({ label: "go-test", cmd: "go", args: ["test", "./..."] });
	}

	if (
		fs.existsSync(path.join(cwd, "pyproject.toml")) ||
		fs.existsSync(path.join(cwd, "pytest.ini"))
	) {
		if (
			fs.existsSync(path.join(cwd, "tests")) ||
			fs.existsSync(path.join(cwd, "test"))
		) {
			hasTests = true;
			checks.push({ label: "pytest", cmd: "pytest", args: ["-q"] });
		}
	}

	if (fs.existsSync(path.join(cwd, "flake.nix"))) {
		checks.push({
			label: "nix-flake-check",
			cmd: "nix",
			args: ["flake", "check", "--no-build"],
		});
	}

	return { checks, hasTests, hasFeatureMap };
}

function getUntrackedEditedFiles(cwd, editedFiles = []) {
	const diffs = [];
	for (const filePath of editedFiles) {
		if (!filePath || !fs.existsSync(filePath)) continue;
		const rel = path.relative(cwd, filePath);
		if (!rel || rel.startsWith("..")) continue;
		const tracked = execQuick(
			"git",
			["ls-files", "--error-unmatch", rel],
			cwd,
			5000,
		);
		if (tracked.ok) continue;
		const res = execQuick(
			"git",
			["diff", "--no-index", "--", "/dev/null", rel],
			cwd,
			10000,
		);
		if (res.out.startsWith("diff --git")) diffs.push(res.out);
	}
	return diffs.join("\n");
}

function getGitDiff(cwd, editedFiles = []) {
	const parts = [];
	const diff = execQuick("git", ["diff", "HEAD"], cwd, 15000);
	if (diff.ok) {
		if (diff.out) parts.push(diff.out);
	} else {
		const cached = execQuick("git", ["diff", "--cached"], cwd, 15000);
		if (cached.ok && cached.out) parts.push(cached.out);
		const unstaged = execQuick("git", ["diff"], cwd, 15000);
		if (unstaged.ok && unstaged.out) parts.push(unstaged.out);
	}
	const untracked = getUntrackedEditedFiles(cwd, editedFiles);
	if (untracked) parts.push(untracked);
	if (parts.length === 0 && editedFiles.length > 0) {
		const rels = editedFiles
			.map((f) => path.relative(cwd, f))
			.filter((r) => r && !r.startsWith(".."));
		if (rels.length > 0) {
			const committed = execQuick(
				"git",
				["show", "--format=", "HEAD", "--", ...rels],
				cwd,
				15000,
			);
			if (committed.ok && committed.out) parts.push(committed.out);
		}
	}
	return parts.join("\n");
}

const AGY_MODEL_EFFORT_SUFFIX_RE = /-(?:none|low|medium|high|xhigh|max)$/;

export function buildAgyPrintArgs({
	prompt,
	mode = "plan",
	effort = "",
	model = "",
	timeoutMs = 95000,
}) {
	const args = [
		"--disable-slash-commands",
		"--print-timeout",
		`${Math.floor(timeoutMs / 1000)}s`,
	];
	if (mode) args.push("--mode", mode);
	const cleanModel = model && model !== "auto" ? model : "";
	if (cleanModel) args.push("--model", cleanModel);
	if (effort && (!cleanModel || !AGY_MODEL_EFFORT_SUFFIX_RE.test(cleanModel))) {
		args.push("--effort", effort);
	}
	args.push(`--print=${prompt}`);
	return args;
}

export function buildOpencodeRunArgs({
	prompt,
	model = "",
	provider = "",
	auto = false,
	archived = true,
	standalone = true,
	agent = "",
	format = "",
}) {
	const args = ["run"];
	if (standalone) args.push("--standalone");
	if (archived) args.push("--archived");
	if (format) args.push("--format", format);
	if (agent) args.push("--agent", agent);
	if (auto) args.push("--auto");
	const cleanModel = model && model !== "auto" ? model : "";
	if (cleanModel) {
		const fullModel =
			provider && !cleanModel.includes("/")
				? `${provider}/${cleanModel}`
				: cleanModel;
		args.push("--model", fullModel);
	}
	args.push(prompt);
	return args;
}

const ANSI_ESCAPE_RE = new RegExp(
	`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`,
	"g",
);

export function parseOpencodeOutput(raw) {
	const cleaned = String(raw ?? "").replace(ANSI_ESCAPE_RE, "");
	const texts = [];
	let sawJsonEvent = false;
	for (const line of cleaned.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			const event = JSON.parse(trimmed);
			if (!event || typeof event !== "object") continue;
			if (typeof event.type === "string") sawJsonEvent = true;
			if (event.type === "text" && typeof event.part?.text === "string") {
				texts.push(event.part.text);
			}
		} catch {
			// Ignore non-JSON lines
		}
	}
	if (sawJsonEvent) return texts.join("\n").trim();
	return cleaned.trim();
}

export function invokeFreshContextPrompt({
	harness,
	cwd,
	prompt,
	model,
	provider,
	effort = "medium",
	timeoutMs = 95000,
}) {
	const internalEnv = { FLINT_HARNESS_INTERNAL: "1" };

	if (harness === "opencode") {
		const args = buildOpencodeRunArgs({
			prompt,
			model,
			provider,
			auto: false,
			archived: true,
			standalone: true,
			agent: "plan",
			format: "json",
		});
		const res = execQuick("opencode", args, cwd, timeoutMs, internalEnv);
		return { ...res, out: parseOpencodeOutput(res.out) };
	}

	const args = buildAgyPrintArgs({
		prompt,
		mode: "plan",
		effort,
		model,
		timeoutMs,
	});
	return execQuick("agy", args, cwd, timeoutMs + 5000, internalEnv);
}

function runFreshAdversarialReview({
	harness,
	cwd,
	spec,
	diff,
	evidence = "",
	model,
	provider,
	effort,
}) {
	if (!diff.trim()) {
		return { ok: true, ran: false, skipped: false, error: "", findings: "" };
	}
	const clippedDiff =
		diff.length > 24000 ? `${diff.slice(0, 24000)}\n...[diff truncated]` : diff;
	const reviewPrompt = [
		"You are a zero-history adversarial code reviewer. You have NO sunk-cost attachment to this patch.",
		"Inspect ONLY the spec, recorded runtime evidence, and git diff below for:",
		"1. Potential bugs & logic errors",
		"2. Edge cases / where this can break at runtime",
		"3. Performance bottlenecks / resource leaks",
		"4. Quick fixes / hacks / linter suppressions",
		"5. Unrequested comments or markdown bloat",
		"6. Runtime proof sufficiency: verify whether the recorded verification commands actually exercise and prove the changed behavior (not just syntax/compile) — flag if missing or weak",
		'If there are NO concrete issues, reply ONLY with: "PASS"',
		"Otherwise list concrete, minimal findings with file:line.",
		"",
		`ORIGINAL SPEC:\n${spec || "(not provided; infer intent from diff)"}`,
		"",
		`RECORDED RUNTIME EVIDENCE:\n${evidence || "(none recorded)"}`,
		"",
		`GIT DIFF:\n${clippedDiff}`,
	].join("\n");

	const res = invokeFreshContextPrompt({
		harness,
		cwd,
		prompt: reviewPrompt,
		model,
		provider,
		effort,
	});
	if (!res.ok) {
		return {
			ok: true,
			ran: false,
			skipped: true,
			error: String(res.out || "reviewer command failed").slice(0, 200),
			findings: "",
		};
	}
	const clean = res.out.trim();
	return {
		ok: /^PASS\b/i.test(clean),
		ran: true,
		skipped: false,
		error: "",
		findings: clean,
	};
}

export function evaluateStopHook(input, opts = {}) {
	if (process.env.FLINT_HARNESS_INTERNAL === "1" && !opts.ignoreInternalGuard) {
		return { decision: "allow" };
	}

	const config = opts.config ?? loadConfig();
	const cwd = input.cwd ?? process.cwd();
	const harness = input.harness ?? (process.env.OPENCODE ? "opencode" : "agy");
	const sessionId = resolveSessionId(
		input.conversationId ?? input.sessionId,
		cwd,
	);
	const session = opts.session ?? loadSession(sessionId);

	const activeModel =
		(input.modelName && input.modelName !== "auto" ? input.modelName : "") ||
		input.model ||
		session.parentModel ||
		"";
	const latestInput =
		typeof input.lastUserInput === "string" ? input.lastUserInput.trim() : "";
	const baseSpec = input.spec || session.originalSpec || latestInput || "";
	const activeSpec =
		latestInput && latestInput !== baseSpec && baseSpec
			? `${baseSpec}\n\nLatest user follow-up: ${latestInput}`
			: baseSpec;
	const transcriptPath = input.transcriptPath || session.transcriptPath || "";

	// Skip non-coding turns, active background tasks, or user-cancelled/error stops
	if (input.fullyIdle === false) {
		return { decision: "allow" };
	}
	const reason = String(input.terminationReason ?? "NO_TOOL_CALL");
	if (reason !== "NO_TOOL_CALL" && reason !== "AGENT_END") {
		return { decision: "allow" };
	}
	if (!session.editedFiles || session.editedFiles.length === 0) {
		return { decision: "allow" };
	}

	// 1. Respect per-conversation / global verify-loop configuration
	const effectiveLoop =
		session.loopEnabled !== null
			? session.loopEnabled
			: config.verifyLoop === "on"
				? true
				: config.verifyLoop === "off"
					? false
					: null;

	if (effectiveLoop === false) {
		const ev = evaluateEvidenceStatus(session);
		if (!opts.dryRun) {
			logTrace({
				phase: "stop",
				harness,
				sessionId,
				model: activeModel,
				loopState: "off",
				round: 0,
				checksRun: 0,
				failedChecks: 0,
				reviewRan: false,
				reviewSkipped: true,
				reviewIssues: false,
				evidenceMissing: !ev.hasFreshPass,
				evidenceCount: ev.runsCount,
				evidencePassed: ev.hasFreshPass,
			});
		}
		if (!ev.hasFreshPass) {
			return {
				decision: "allow",
				note: `No passing verification command recorded since last edit (${ev.summary}).`,
			};
		}
		return { decision: "allow" };
	}

	if (effectiveLoop === null) {
		if (session.loopPrompted) {
			return { decision: "allow" };
		}
		session.loopPrompted = true;
		if (!opts.dryRun) saveSession(session);
		const askTool = harness === "opencode" ? "question" : "ask_question";
		return {
			decision: "continue",
			needsLoopChoice: true,
			reason: `PostHook Verification Loop is in "ask" mode for this conversation. Before finishing, call \`${askTool}\` to ask the user (Yes / No): "Aktifkan verification loop (compiler/tests + fresh-context adversarial review, max ${config.maxRounds} putaran) untuk conversation ini?". Then persist their answer by running \`flint-harness loop --session ${sessionId} on\` (if Yes, and continue verification) or \`flint-harness loop --session ${sessionId} off\` (if No, then finish).`,
		};
	}

	// 2. Enforce max loop rounds (default 2)
	if (session.rounds >= config.maxRounds) {
		session.rounds = 0;
		session.editedFiles = [];
		if (!opts.dryRun) saveSession(session);
		return { decision: "allow" };
	}

	session.rounds += 1;
	const { checks, hasTests, hasFeatureMap } = detectProjectChecks(cwd);
	const evidenceStatus = evaluateEvidenceStatus(session);
	const failedChecks = [];

	if (!opts.skipExec) {
		for (const chk of checks) {
			const res = execQuick(chk.cmd, chk.args, cwd, 90000);
			if (!res.ok) {
				const shaped = shapeOutput(res.out, {
					cwd,
					maxLines: 50,
					maxChars: 2500,
				});
				failedChecks.push(`[${chk.label}]\n${shaped.text}`);
			}
		}
	}

	const evidenceMissing = !evidenceStatus.hasFreshPass;

	// 3. Fresh-context adversarial review (only when deterministic checks pass)
	let reviewFindings = "";
	let reviewRan = false;
	let reviewSkipped = false;
	let reviewError = "";
	if (failedChecks.length === 0 && !evidenceMissing && !opts.skipReview) {
		const diff = getGitDiff(cwd, session.editedFiles);
		const review = runFreshAdversarialReview({
			harness,
			cwd,
			spec: activeSpec,
			diff,
			evidence: formatEvidenceForReviewer(session),
			model: activeModel,
			provider: input.provider ?? session.parentProvider,
			effort: config.reviewerEffort,
		});
		reviewRan = Boolean(review.ran);
		reviewSkipped = Boolean(review.skipped);
		reviewError = review.error ?? "";
		if (!review.ok && review.findings) {
			reviewFindings = shapeOutput(review.findings, {
				cwd,
				maxLines: 60,
				maxChars: 3000,
			}).text;
		}
	}

	const issues = [];
	if (failedChecks.length > 0) {
		issues.push(
			`Deterministic verifiers failed:\n${failedChecks.join("\n\n")}`,
		);
	}
	if (evidenceMissing) {
		const detail = evidenceStatus.latestFail
			? `Latest verification failed: ${evidenceStatus.summary}.`
			: evidenceStatus.stalePass
				? `Previous verification is stale: ${evidenceStatus.summary}.`
				: "No passing verification command was run after the latest code edit.";
		issues.push(
			`Missing runtime verification evidence: ${detail} Run a real test/build/check/smoke/e2e command (or a \`.flint-verify.json\` runtimeCheck) and confirm exit code 0 before stopping.`,
		);
	}
	if (reviewFindings) {
		issues.push(
			`Fresh-context adversarial review findings:\n${reviewFindings}`,
		);
	}

	const askTool = harness === "opencode" ? "question" : "ask_question";
	const recommendations = [];
	if (!hasTests) {
		recommendations.push(
			`No test suite detected — offer via \`${askTool}\` (Yes/No) to add targeted tests.`,
		);
	}
	if (!hasFeatureMap) {
		recommendations.push(
			`No feature map detected — offer via \`${askTool}\` (Yes/No) to generate \`.tmp/FEATURE_MAP.md\` (with \`.tmp/\` gitignored) if helpful.`,
		);
	}

	const stopSummary = {
		ts: new Date().toISOString(),
		round: session.rounds,
		checksRun: opts.skipExec ? 0 : checks.length,
		failedChecks: failedChecks.length,
		evidenceMissing,
		evidenceCount: evidenceStatus.runsCount,
		evidencePassed: !evidenceMissing,
		reviewRan,
		reviewSkipped,
		...(reviewError ? { reviewError } : {}),
		reviewIssues: Boolean(reviewFindings),
		hasTests,
	};
	session.lastStop = stopSummary;

	if (!opts.dryRun) {
		saveSession(session);
		logTrace({
			phase: "stop",
			harness,
			sessionId,
			model: activeModel,
			loopState: "on",
			round: session.rounds,
			checksRun: stopSummary.checksRun,
			failedChecks: failedChecks.length,
			evidenceMissing,
			evidenceCount: evidenceStatus.runsCount,
			evidencePassed: !evidenceMissing,
			reviewRan,
			reviewSkipped,
			...(reviewError ? { reviewError } : {}),
			reviewIssues: Boolean(reviewFindings),
			hasTests,
		});
	}

	if (issues.length > 0) {
		if (!opts.dryRun) {
			captureFailureFixture({
				kind: "stop-verification",
				key: `${path.basename(cwd)}:${failedChecks.length}:${Boolean(reviewFindings)}`,
				spec: activeSpec.slice(0, 400),
				transcriptPath,
				summary: issues[0].slice(0, 240),
			});
		}
		return {
			decision: "continue",
			reason: [
				`Verification Loop (round ${session.rounds}/${config.maxRounds}) found issues — fix root causes (NO quick fixes) and re-verify:`,
				...issues,
				...(recommendations.length
					? ["Recommendations:", ...recommendations]
					: []),
			].join("\n\n"),
		};
	}

	// Passed all deterministic checks & fresh-context review
	session.rounds = 0;
	session.editedFiles = [];
	if (!opts.dryRun) saveSession(session);

	if (recommendations.length > 0 && !session.recommendedMissingArtifacts) {
		session.recommendedMissingArtifacts = true;
		if (!opts.dryRun) saveSession(session);
		return {
			decision: "continue",
			reason: `Verification passed cleanly. Before ending, briefly ask the user via \`${askTool}\` (Yes/No):\n- ${recommendations.join("\n- ")}`,
		};
	}

	const reviewTag = reviewRan
		? "review=PASS"
		: reviewSkipped
			? "review=skipped"
			: "review=none";
	return {
		decision: "allow",
		summary: `StopHook passed (checks=${stopSummary.checksRun}, ${reviewTag})`,
	};
}
