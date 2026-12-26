import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "./state.mjs";
import { invokeFreshContextPrompt } from "./stop-hook.mjs";

export function readTraceEvents(opts = {}) {
	if (!fs.existsSync(PATHS.tracesDir)) return [];
	const files = fs
		.readdirSync(PATHS.tracesDir)
		.filter((f) => f.endsWith(".jsonl"))
		.sort();

	const events = [];
	for (const f of files) {
		const content = fs.readFileSync(path.join(PATHS.tracesDir, f), "utf8");
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			try {
				events.push(JSON.parse(line));
			} catch {
				// Skip malformed JSONL lines
			}
		}
	}
	if (typeof opts.limit === "number" && opts.limit > 0) {
		return events.slice(-opts.limit);
	}
	return events;
}

export function computeTrustMetrics(events = readTraceEvents()) {
	const ruleCounts = {};
	const errorCounts = {};
	const harnessCounts = { agy: 0, opencode: 0, cli: 0, legacy: 0 };
	const trendMap = new Map();

	let rawBytesTotal = 0;
	let shapedBytesTotal = 0;
	let stopEvaluated = 0;
	let stopFailures = 0;
	let reviewRanCount = 0;
	let reviewIssues = 0;
	let skippedReviews = 0;
	let evidenceRuns = 0;
	let evidencePassCount = 0;
	let evidenceFailCount = 0;
	let stopsWithEvidenceField = 0;
	let stopsWithEvidencePass = 0;
	let unverifiedStops = 0;
	let verifyLoopOnCount = 0;
	let verifyLoopOffCount = 0;

	const ensureDay = (ts) => {
		const day = typeof ts === "string" ? ts.slice(0, 10) : "";
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
		let bucket = trendMap.get(day);
		if (!bucket) {
			bucket = {
				date: day,
				events: 0,
				stops: 0,
				failures: 0,
				reviewIssues: 0,
				doomLoops: 0,
				evidencePasses: 0,
			};
			trendMap.set(day, bucket);
		}
		return bucket;
	};

	for (const ev of events) {
		const h =
			ev.harness === "agy" || ev.harness === "opencode" || ev.harness === "cli"
				? ev.harness
				: "legacy";
		harnessCounts[h] += 1;

		const dayBucket = ensureDay(ev.ts);
		if (dayBucket) dayBucket.events += 1;

		if (ev.rule) {
			ruleCounts[ev.rule] = (ruleCounts[ev.rule] ?? 0) + 1;
			if (ev.rule === "doom-loop-breaker" && dayBucket) {
				dayBucket.doomLoops += 1;
			}
		}
		if (ev.error) errorCounts[ev.error] = (errorCounts[ev.error] ?? 0) + 1;
		if (typeof ev.rawBytes === "number") rawBytesTotal += ev.rawBytes;
		if (typeof ev.shapedBytes === "number") shapedBytesTotal += ev.shapedBytes;

		if (ev.phase === "evidence") {
			evidenceRuns += 1;
			if (ev.ok) {
				evidencePassCount += 1;
				if (dayBucket) dayBucket.evidencePasses += 1;
			} else {
				evidenceFailCount += 1;
			}
		}

		if (ev.phase === "stop") {
			if (ev.loopState === "off") {
				verifyLoopOffCount += 1;
			} else {
				verifyLoopOnCount += 1;
				stopEvaluated += 1;
				if (dayBucket) dayBucket.stops += 1;
				const failed =
					(typeof ev.failedChecks === "number" && ev.failedChecks > 0) ||
					ev.evidenceMissing === true ||
					Boolean(ev.reviewIssues);
				if (failed) {
					stopFailures += 1;
					if (dayBucket) dayBucket.failures += 1;
				}
				if (ev.reviewRan) reviewRanCount += 1;
				if (ev.reviewSkipped) skippedReviews += 1;
				if (ev.reviewIssues) {
					reviewIssues += 1;
					if (dayBucket) dayBucket.reviewIssues += 1;
				}
			}

			if (typeof ev.evidenceMissing === "boolean") {
				stopsWithEvidenceField += 1;
				if (ev.evidenceMissing) {
					unverifiedStops += 1;
				} else {
					stopsWithEvidencePass += 1;
				}
			}
		}
	}

	const pct = (num, den) =>
		den > 0 ? Number(((num / den) * 100).toFixed(1)) : null;

	const savingsPct =
		rawBytesTotal > 0
			? Number(
					(((rawBytesTotal - shapedBytesTotal) / rawBytesTotal) * 100).toFixed(
						1,
					),
				)
			: 0;

	const totalLoopDecisions = verifyLoopOnCount + verifyLoopOffCount;
	const dailyTrend = [...trendMap.values()]
		.sort((a, b) => a.date.localeCompare(b.date))
		.slice(-7);

	return {
		totalEvents: events.length,
		harnessCounts,
		ruleCounts,
		errorCounts,
		rawBytesTotal,
		shapedBytesTotal,
		distillationSavingsPct: savingsPct,
		doomLoopCount: ruleCounts["doom-loop-breaker"] ?? 0,
		stopEvaluated,
		stopFailures,
		stopPassRatePct: pct(stopEvaluated - stopFailures, stopEvaluated),
		reviewRanCount,
		reviewIssues,
		reviewCatchRatePct: pct(reviewIssues, reviewRanCount),
		skippedReviews,
		evidenceRuns,
		evidencePassCount,
		evidenceFailCount,
		stopsWithEvidenceField,
		unverifiedStops,
		evidenceCoveragePct: pct(stopsWithEvidencePass, stopsWithEvidenceField),
		verifyLoopOnCount,
		verifyLoopOffCount,
		verifyLoopOnPct: pct(verifyLoopOnCount, totalLoopDecisions),
		dailyTrend,
	};
}

export function analyzeTraceFeedback(opts = {}) {
	const events = opts.events ?? readTraceEvents();
	if (events.length === 0) {
		return {
			totalEvents: 0,
			trust: computeTrustMetrics([]),
			proposals: ["No harness traces recorded yet. Run agent sessions first."],
			stats: {},
		};
	}

	const trust = computeTrustMetrics(events);
	const proposals = [];

	if ((trust.ruleCounts["tokensave-raw-read-cap"] ?? 0) >= 5) {
		proposals.push(
			`[PreHook] Agent attempted unbounded raw reads >200 LOC ${trust.ruleCounts["tokensave-raw-read-cap"]}x — tighten TokenSave guidance in SURGICAL.md or tool descriptions.`,
		);
	}
	if ((trust.ruleCounts["mcp-codemode-only"] ?? 0) >= 3) {
		proposals.push(
			`[MCP Codemode] Agent attempted direct MCP calls ${trust.ruleCounts["mcp-codemode-only"]}x — verify no stale non-proxy server remains in mcp_config.json / mcp.json.`,
		);
	}
	if (trust.doomLoopCount >= 2) {
		proposals.push(
			`[Doom-Loop] Breaker triggered ${trust.doomLoopCount}x — inspect ~/.local/share/flint-harness/evals/ captured fixtures and add targeted linter/test invariants.`,
		);
	}
	if (trust.stopFailures >= 3) {
		proposals.push(
			`[StopHook] Project verifiers failed at stop-time ${trust.stopFailures}x — consider moving the failing check into per-edit post-hook.mjs for faster feedback.`,
		);
	}
	if (trust.reviewIssues >= 3) {
		proposals.push(
			`[Adversarial Review] Fresh-context reviewer caught issues ${trust.reviewIssues}x — mine recurring patterns into deterministic linter rules.`,
		);
	}
	if (trust.unverifiedStops >= 2) {
		proposals.push(
			`[Evidence Gate] ${trust.unverifiedStops} stop(s) lacked fresh passing runtime verification — add \`.flint-verify.json\` via /create-verification-skill.`,
		);
	}
	if (trust.evidenceCoveragePct !== null && trust.evidenceCoveragePct < 70) {
		proposals.push(
			`[Trust] Evidence coverage is ${trust.evidenceCoveragePct}% — run real tests/checks before handback to raise trust above 85%.`,
		);
	}
	if (trust.skippedReviews >= 2) {
		proposals.push(
			`[Reviewer] Fresh-context review was skipped ${trust.skippedReviews}x — inspect reviewError fields in Traces tab.`,
		);
	}

	const topErrors = Object.entries(trust.errorCounts)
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

	const report = {
		totalEvents: trust.totalEvents,
		stats: {
			ruleCounts: trust.ruleCounts,
			harnessCounts: trust.harnessCounts,
			stopFailures: trust.stopFailures,
			reviewIssues: trust.reviewIssues,
			unverifiedStops: trust.unverifiedStops,
			evidenceCoveragePct: trust.evidenceCoveragePct,
			distillationSavingsPct: trust.distillationSavingsPct,
			rawBytesTotal: trust.rawBytesTotal,
			shapedBytesTotal: trust.shapedBytesTotal,
		},
		trust,
		proposals,
	};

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
