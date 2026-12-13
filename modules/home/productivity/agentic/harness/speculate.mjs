import { execFile, execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { detectProjectChecks, invokeFreshContextPrompt } from "./stop-hook.mjs";

const execFileAsync = promisify(execFile);

function gitSync(cwd, args) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function createBaseSnapshot(repoRoot) {
	// `git stash create` captures staged + unstaged edits into a detached commit
	// WITHOUT modifying the working tree or stash list. Returns "" if clean.
	try {
		const stashObj = gitSync(repoRoot, ["stash", "create"]);
		if (stashObj) return { ref: stashObj, dirty: true };
	} catch {
		// Fall back to HEAD
	}
	return { ref: gitSync(repoRoot, ["rev-parse", "HEAD"]), dirty: false };
}

function runAgentInWorktree({ harness, worktreeDir, prompt, model, provider }) {
	const internalEnv = { ...process.env, FLINT_HARNESS_INTERNAL: "1" };
	if (harness === "pi") {
		const args = ["--print", "--no-session", "--thinking", "medium"];
		if (provider) args.push("--provider", provider);
		if (model && model !== "auto") args.push("--model", model);
		args.push(prompt);
		return execFileAsync("pi", args, {
			cwd: worktreeDir,
			env: internalEnv,
			timeout: 300000,
			encoding: "utf8",
		});
	}
	const args = [
		"--print",
		"--disable-slash-commands",
		"--mode",
		"accept-edits",
		"--effort",
		"medium",
		"--print-timeout",
		"300s",
	];
	if (model && model !== "auto") args.push("--model", model);
	args.push(prompt);
	return execFileAsync("agy", args, {
		cwd: worktreeDir,
		env: internalEnv,
		timeout: 310000,
		encoding: "utf8",
	});
}

async function scoreWorktree(worktreeDir, baseRef) {
	const { checks } = detectProjectChecks(worktreeDir);
	let passed = 0;
	let failed = 0;
	const details = [];

	for (const chk of checks) {
		try {
			await execFileAsync(chk.cmd, chk.args, {
				cwd: worktreeDir,
				timeout: 90000,
				encoding: "utf8",
			});
			passed++;
			details.push(`${chk.label}:pass`);
		} catch {
			failed++;
			details.push(`${chk.label}:fail`);
		}
	}

	let diffLines = 0;
	let diffText = "";
	try {
		diffText = gitSync(worktreeDir, ["diff", baseRef]);
		const stat = gitSync(worktreeDir, ["diff", "--numstat", baseRef]);
		for (const line of stat.split("\n").filter(Boolean)) {
			const [add, del] = line.split("\t");
			diffLines += (Number(add) || 0) + (Number(del) || 0);
		}
	} catch {
		diffLines = 9999;
	}

	const changed = diffLines > 0;
	const score =
		(changed ? 10 : -50) +
		passed * 100 -
		failed * 120 -
		Math.min(diffLines / 50, 20);
	return {
		score: Number(score.toFixed(1)),
		passed,
		failed,
		diffLines,
		diffText,
		details,
	};
}

function judgePassingTie({
	candidates,
	prompt,
	harness,
	cwd,
	model,
	provider,
}) {
	const sections = candidates.map(
		(c) =>
			`=== BRANCH ${c.index} (${c.diffLines} diff lines) ===\n${c.diffText.slice(0, 8000)}`,
	);
	const judgePrompt = [
		"You are a zero-history principal engineer judging multiple candidate patches that all passed deterministic verification.",
		"Pick the single best branch based on: (1) true root-cause fix without quick fixes/hacks, (2) architectural cleanliness, (3) edge-case safety, (4) minimal unnecessary churn.",
		'Reply ONLY with JSON: {"winner": <branchNumber>, "reason": "<one sentence>"}',
		"",
		`TASK:\n${prompt}`,
		"",
		sections.join("\n\n"),
	].join("\n");

	const res = invokeFreshContextPrompt({
		harness,
		cwd,
		prompt: judgePrompt,
		model,
		provider,
		effort: "medium",
		timeoutMs: 60000,
	});
	if (!res.ok) return null;
	const match = res.out.match(/\{[\s\S]*\}/);
	if (!match) return null;
	try {
		const parsed = JSON.parse(match[0]);
		const picked = candidates.find((c) => c.index === Number(parsed.winner));
		return picked
			? { winner: picked, reason: String(parsed.reason ?? "") }
			: null;
	} catch {
		return null;
	}
}

export async function runSpeculativeExecution({
	cwd,
	prompt,
	branches = 2,
	harness = "agy",
	model = "",
	provider = "",
	applyWinner = true,
}) {
	const n = Math.min(Math.max(Number(branches) || 2, 2), 4);
	const repoRoot = gitSync(cwd, ["rev-parse", "--show-toplevel"]);
	const snapshot = createBaseSnapshot(repoRoot);
	const runId = crypto.randomBytes(4).toString("hex");
	const tmpRoot = path.join(os.tmpdir(), `flint-speculate-${runId}`);
	fs.mkdirSync(tmpRoot, { recursive: true });

	const strategies = [
		"Approach A: Prioritize the smallest, most surgical root-cause fix reusing existing abstractions.",
		"Approach B: Prioritize clean structural separation and strict boundary/type invariants.",
		"Approach C: Prioritize defensive edge-case handling and deterministic verification.",
		"Approach D: Explore an alternative minimal design from first principles.",
	];

	const created = [];
	try {
		for (let i = 0; i < n; i++) {
			const dir = path.join(tmpRoot, `branch-${i + 1}`);
			const branchName = `flint-speculate-${runId}-${i + 1}`;
			gitSync(repoRoot, [
				"worktree",
				"add",
				"-b",
				branchName,
				dir,
				snapshot.ref,
			]);
			created.push({ index: i + 1, dir, branchName });
		}

		const results = await Promise.all(
			created.map(async (entry) => {
				const branchPrompt = `${prompt}\n\n[${strategies[entry.index - 1]}]`;
				let agentOk = true;
				try {
					await runAgentInWorktree({
						harness,
						worktreeDir: entry.dir,
						prompt: branchPrompt,
						model,
						provider,
					});
				} catch {
					agentOk = false;
				}
				const evalRes = await scoreWorktree(entry.dir, snapshot.ref);
				return { ...entry, agentOk, ...evalRes };
			}),
		);

		results.sort((a, b) => b.score - a.score);

		// Tie-breaker: run fresh-context judge ONLY when >=2 branches passed all deterministic checks
		const passing = results.filter((r) => r.failed === 0 && r.diffLines > 0);
		let winner = results[0];
		let judgeReason = "";
		if (passing.length >= 2) {
			const judged = judgePassingTie({
				candidates: passing,
				prompt,
				harness,
				cwd: repoRoot,
				model,
				provider,
			});
			if (judged) {
				winner = judged.winner;
				judgeReason = judged.reason;
			}
		}

		let merged = false;
		if (applyWinner && winner && winner.failed === 0 && winner.diffText) {
			const patchFile = path.join(tmpRoot, "winner.patch");
			fs.writeFileSync(patchFile, `${winner.diffText}\n`, "utf8");
			gitSync(repoRoot, ["apply", "--3way", patchFile]);
			merged = true;
		}

		return {
			baseSnapshotDirty: snapshot.dirty,
			winner: winner
				? {
						branch: winner.index,
						score: winner.score,
						passed: winner.passed,
						failed: winner.failed,
						diffLines: winner.diffLines,
						judgeReason: judgeReason || undefined,
					}
				: null,
			merged,
			scoreboard: results.map((r) => ({
				branch: r.index,
				score: r.score,
				passed: r.passed,
				failed: r.failed,
				diffLines: r.diffLines,
				checks: r.details,
			})),
		};
	} finally {
		for (const entry of created) {
			try {
				gitSync(repoRoot, ["worktree", "remove", "--force", entry.dir]);
			} catch {
				// Best effort cleanup
			}
			try {
				gitSync(repoRoot, ["branch", "-D", entry.branchName]);
			} catch {
				// Best effort cleanup
			}
		}
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}
