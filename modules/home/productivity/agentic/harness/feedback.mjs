import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "./state.mjs";
import { invokeFreshContextPrompt } from "./stop-hook.mjs";

export function analyzeTraceFeedback(opts = {}) {
	if (!fs.existsSync(PATHS.tracesDir)) {
		return {
			totalEvents: 0,
			proposals: ["No harness traces recorded yet. Run agent sessions first."],
			stats: {},
		};
	}

	const files = fs
		.readdirSync(PATHS.tracesDir)
		.filter((f) => f.endsWith(".jsonl"))
		.sort();

	let totalEvents = 0;
	const ruleCounts = {};
	const errorCounts = {};
	let rawBytesTotal = 0;
	let shapedBytesTotal = 0;
	let stopFailures = 0;
	let reviewIssues = 0;

	for (const f of files) {
		const content = fs.readFileSync(path.join(PATHS.tracesDir, f), "utf8");
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			try {
				const ev = JSON.parse(line);
				totalEvents++;
				if (ev.rule) ruleCounts[ev.rule] = (ruleCounts[ev.rule] ?? 0) + 1;
				if (ev.error) errorCounts[ev.error] = (errorCounts[ev.error] ?? 0) + 1;
				if (typeof ev.rawBytes === "number") rawBytesTotal += ev.rawBytes;
				if (typeof ev.shapedBytes === "number")
					shapedBytesTotal += ev.shapedBytes;
				if (ev.phase === "stop" && ev.failedChecks > 0) stopFailures++;
				if (ev.phase === "stop" && ev.reviewIssues) reviewIssues++;
			} catch {
				// Skip malformed JSONL lines
			}
		}
	}

	const proposals = [];

	if ((ruleCounts["tokensave-raw-read-cap"] ?? 0) >= 5) {
		proposals.push(
			`[PreHook] Agent attempted unbounded raw reads >200 LOC ${ruleCounts["tokensave-raw-read-cap"]}x — tighten TokenSave guidance in SURGICAL.md or tool descriptions.`,
		);
	}
	if ((ruleCounts["mcp-codemode-only"] ?? 0) >= 3) {
		proposals.push(
			`[MCP Codemode] Agent attempted direct MCP calls ${ruleCounts["mcp-codemode-only"]}x — verify no stale non-proxy server remains in mcp_config.json / mcp.json.`,
		);
	}
	if ((ruleCounts["doom-loop-breaker"] ?? 0) >= 2) {
		proposals.push(
			`[Doom-Loop] Breaker triggered ${ruleCounts["doom-loop-breaker"]}x — inspect ~/.local/share/flint-harness/evals/ captured fixtures and add targeted linter/test invariants.`,
		);
	}
	if (stopFailures >= 3) {
		proposals.push(
			`[StopHook] Project verifiers failed at stop-time ${stopFailures}x — consider moving the failing check into per-edit post-hook.mjs for faster feedback.`,
		);
	}
	if (reviewIssues >= 3) {
		proposals.push(
			`[Adversarial Review] Fresh-context reviewer caught issues ${reviewIssues}x — mine recurring patterns into deterministic linter rules.`,
		);
	}

	const topErrors = Object.entries(errorCounts)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 5);
	for (const [sig, count] of topErrors) {
		if (count >= 3) {
			proposals.push(
				`[Recurring Error x${count}] "${sig}" — consider adding a pre-hook guard or dedicated linter rule.`,
			);
		}
	}

	if (proposals.length === 0) {
		proposals.push(
			"No recurring failure patterns detected across recorded traces — current guardrails are holding cleanly.",
		);
	}

	const savingsPct =
		rawBytesTotal > 0
			? Number(
					(((rawBytesTotal - shapedBytesTotal) / rawBytesTotal) * 100).toFixed(
						1,
					),
				)
			: 0;

	const report = {
		totalEvents,
		stats: {
			ruleCounts,
			stopFailures,
			reviewIssues,
			distillationSavingsPct: savingsPct,
			rawBytesTotal,
			shapedBytesTotal,
		},
		proposals,
	};

	// Optional semantic trace-to-harness analyzer (`flint-harness feedback --analyze`)
	if (opts.analyze) {
		const fixtures = [];
		if (fs.existsSync(PATHS.evalsDir)) {
			for (const f of fs
				.readdirSync(PATHS.evalsDir)
				.filter((x) => x.endsWith(".json"))
				.slice(-10)) {
				try {
					fixtures.push(
						JSON.parse(fs.readFileSync(path.join(PATHS.evalsDir, f), "utf8")),
					);
				} catch {
					// Skip malformed fixture
				}
			}
		}
		const prompt = [
			"You are a harness engineering reviewer analyzing real failure telemetry and captured fixtures.",
			"Propose at most 5 concrete, minimal, deterministic guardrails (linter rules, pre/post hook invariants, or tool description refinements) to prevent recurring failures.",
			"Do NOT modify files — output a concise reviewable proposal only.",
			"",
			`TELEMETRY SUMMARY:\n${JSON.stringify(report.stats, null, 2)}`,
			"",
			`RECENT CAPTURED FAILURES:\n${JSON.stringify(fixtures, null, 2).slice(0, 8000)}`,
		].join("\n");

		const semantic = invokeFreshContextPrompt({
			harness: opts.harness ?? "agy",
			cwd: process.cwd(),
			prompt,
			model: opts.model ?? "",
			effort: "medium",
			timeoutMs: 90000,
		});
		if (semantic.ok && semantic.out) {
			report.semanticProposals = semantic.out;
		}
	}

	return report;
}
