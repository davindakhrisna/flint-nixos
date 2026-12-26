import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { queryBlastRadius } from "./blast-radius.mjs";
import { evaluateEvidenceStatus } from "./evidence.mjs";
import {
	analyzeTraceFeedback,
	computeTrustMetrics,
	readTraceEvents,
} from "./feedback.mjs";
import {
	deleteFailureFixture,
	listFailureFixtures,
	listSessions,
	loadConfig,
	pruneOldSessions,
	saveConfig,
	saveSession,
} from "./state.mjs";
import { listTools } from "./tools.mjs";

const TABS = ["Overview", "Sessions", "Traces", "Evals", "Config"];
const TRACE_PHASES = [
	"all",
	"pre",
	"post",
	"post-edit",
	"evidence",
	"stop",
	"shaped-run",
	"codemode",
];
const SESSION_FILTERS = ["all", "on", "off", "ask", "dirty", "unverified"];
const CONFIG_FIELDS = [
	{
		key: "verifyLoop",
		label: "verifyLoop",
		type: "enum",
		values: ["ask", "on", "off"],
	},
	{
		key: "maxRounds",
		label: "maxRounds",
		type: "int",
		min: 1,
		max: 10,
		step: 1,
	},
	{
		key: "maxRawReadLines",
		label: "maxRawReadLines",
		type: "int",
		min: 50,
		max: 1000,
		step: 25,
	},
	{
		key: "maxSliceLines",
		label: "maxSliceLines",
		type: "int",
		min: 20,
		max: 400,
		step: 10,
	},
	{
		key: "doomLoopErrorThreshold",
		label: "doomLoopErrorThreshold",
		type: "int",
		min: 2,
		max: 10,
		step: 1,
	},
	{
		key: "doomLoopEditThreshold",
		label: "doomLoopEditThreshold",
		type: "int",
		min: 2,
		max: 10,
		step: 1,
	},
	{
		key: "blastRadiusThreshold",
		label: "blastRadiusThreshold",
		type: "float",
		min: 0.1,
		max: 0.95,
		step: 0.05,
	},
	{
		key: "outputMaxLines",
		label: "outputMaxLines",
		type: "int",
		min: 40,
		max: 500,
		step: 20,
	},
	{
		key: "outputMaxChars",
		label: "outputMaxChars",
		type: "int",
		min: 1000,
		max: 30000,
		step: 1000,
	},
	{
		key: "reviewerEffort",
		label: "reviewerEffort",
		type: "enum",
		values: ["low", "medium", "high"],
	},
];

const C = {
	reset: "\x1b[0m",
	bold: "\x1b[1m",
	dim: "\x1b[2m",
	rev: "\x1b[7m",
	red: "\x1b[31m",
	green: "\x1b[32m",
	yellow: "\x1b[33m",
	blue: "\x1b[34m",
	magenta: "\x1b[35m",
	cyan: "\x1b[36m",
};

export function stripAnsi(str) {
	const raw = String(str ?? "");
	let out = "";
	let i = 0;
	while (i < raw.length) {
		if (raw.charCodeAt(i) === 27 && raw[i + 1] === "[") {
			const end = raw.indexOf("m", i + 2);
			if (end !== -1) {
				i = end + 1;
				continue;
			}
		}
		out += raw[i];
		i += 1;
	}
	return out;
}

export function visibleLen(str) {
	return stripAnsi(str).length;
}

function truncateVisible(str, maxWidth) {
	if (maxWidth <= 0) return "";
	const raw = String(str ?? "").replace(/\r|\n/g, " ");
	if (visibleLen(raw) <= maxWidth) return raw;
	let out = "";
	let vis = 0;
	let i = 0;
	const target = Math.max(0, maxWidth - 1);
	while (i < raw.length && vis < target) {
		if (raw[i] === "\x1b" && raw[i + 1] === "[") {
			const end = raw.indexOf("m", i + 2);
			if (end !== -1) {
				out += raw.slice(i, end + 1);
				i = end + 1;
				continue;
			}
		}
		out += raw[i];
		vis += 1;
		i += 1;
	}
	return `${out}${C.reset}…`;
}

function fitLine(str, width) {
	const t = truncateVisible(str, width);
	const pad = Math.max(0, width - visibleLen(t));
	return `${t}${" ".repeat(pad)}`;
}

function fmtPct(v) {
	return v === null || v === undefined ? "n/a" : `${v}%`;
}

function pctColor(v, good = 85, warn = 60) {
	if (v === null || v === undefined) return C.dim;
	if (v >= good) return C.green;
	if (v >= warn) return C.yellow;
	return C.red;
}

function fmtAge(ts) {
	if (typeof ts !== "number" || ts <= 0) return "?";
	const diff = Math.max(0, Date.now() - ts);
	const mins = Math.floor(diff / 60000);
	if (mins < 1) return "now";
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

function hBar(value, max, width, color = C.cyan) {
	if (width <= 0) return "";
	const filled =
		max > 0 ? Math.min(width, Math.round((value / max) * width)) : 0;
	return `${color}${"█".repeat(filled)}${C.dim}${"░".repeat(width - filled)}${C.reset}`;
}

function sparkline(values) {
	const chars = "▁▂▃▄▅▆▇█";
	const max = Math.max(0, ...values);
	if (max === 0) return `${C.dim}${chars[0].repeat(values.length)}${C.reset}`;
	return values
		.map((v) => {
			const idx = Math.min(
				chars.length - 1,
				Math.round((v / max) * (chars.length - 1)),
			);
			return chars[idx];
		})
		.join("");
}

function detectBin(name) {
	const res = spawnSync("which", [name], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	return res.status === 0;
}

function probeEnvironment(cwd) {
	const home = os.homedir();
	return {
		bins: {
			agy: detectBin("agy"),
			opencode: detectBin("opencode"),
			tokensave: detectBin("tokensave"),
			rtk: detectBin("rtk"),
		},
		plugins: {
			agyPlugin: fs.existsSync(
				path.join(home, ".gemini/config/plugins/flint-harness/hooks.json"),
			),
			opencodePlugin: fs.existsSync(
				path.join(home, ".config/opencode/plugins/flint-harness/index.js"),
			),
			trustRule: fs.existsSync(path.join(home, ".config/opencode/AGENTS.md")),
		},
		tools: listTools(cwd),
	};
}

export function createInitialState(opts = {}) {
	return {
		cwd: opts.cwd ?? process.cwd(),
		tab: 0,
		selected: [0, 0, 0, 0, 0],
		scroll: [0, 0, 0, 0, 0],
		paused: false,
		lastRefresh: "",
		toast: "",
		toastAt: 0,
		confirm: null,
		inputMode: null,
		inputBuffer: "",
		traceQuery: "",
		tracePhaseIdx: 0,
		sessionQuery: "",
		sessionFilterIdx: 0,
		evalOutputTitle: "",
		evalOutputLines: [],
		evalRunning: false,
		evalShowOutput: false,
		blastResult: null,
		config: loadConfig(),
		trust: computeTrustMetrics([]),
		proposals: [],
		sessions: [],
		traces: [],
		fixtures: [],
		env: { bins: {}, plugins: {}, tools: [] },
	};
}

function loadSnapshot(state, includeEnv = false) {
	const events = readTraceEvents();
	const feedback = analyzeTraceFeedback({ events });
	state.trust = feedback.trust;
	state.proposals = feedback.proposals;
	state.traces = events.slice(-500).reverse();
	state.sessions = listSessions({ limit: 200 });
	state.fixtures = listFailureFixtures();
	state.config = loadConfig();
	if (includeEnv) {
		state.env = probeEnvironment(state.cwd);
	}
	state.lastRefresh = new Date().toLocaleTimeString();
}

function getFilteredSessions(state) {
	const mode = SESSION_FILTERS[state.sessionFilterIdx] ?? "all";
	const q = state.sessionQuery.trim().toLowerCase();
	return state.sessions.filter((s) => {
		const loopState =
			s.loopEnabled === true ? "on" : s.loopEnabled === false ? "off" : "ask";
		const ev = evaluateEvidenceStatus(s);
		if (mode === "on" && loopState !== "on") return false;
		if (mode === "off" && loopState !== "off") return false;
		if (mode === "ask" && loopState !== "ask") return false;
		if (
			mode === "dirty" &&
			(!Array.isArray(s.editedFiles) || s.editedFiles.length === 0)
		)
			return false;
		if (mode === "unverified" && (!ev.hasEdits || ev.hasFreshPass))
			return false;
		if (q) {
			const hay =
				`${s.id ?? ""} ${s.originalSpec ?? ""} ${s.parentModel ?? ""} ${(s.editedFiles ?? []).join(" ")}`.toLowerCase();
			if (!hay.includes(q)) return false;
		}
		return true;
	});
}

function getFilteredTraces(state) {
	const phase = TRACE_PHASES[state.tracePhaseIdx] ?? "all";
	const q = state.traceQuery.trim().toLowerCase();
	return state.traces.filter((ev) => {
		if (phase !== "all" && ev.phase !== phase) return false;
		if (q) {
			const hay = JSON.stringify(ev).toLowerCase();
			if (!hay.includes(q)) return false;
		}
		return true;
	});
}

function clampSelection(state, tabIdx, len, listHeight) {
	if (len <= 0) {
		state.selected[tabIdx] = 0;
		state.scroll[tabIdx] = 0;
		return;
	}
	if (state.selected[tabIdx] >= len) state.selected[tabIdx] = len - 1;
	if (state.selected[tabIdx] < 0) state.selected[tabIdx] = 0;
	if (state.selected[tabIdx] < state.scroll[tabIdx]) {
		state.scroll[tabIdx] = state.selected[tabIdx];
	}
	if (state.selected[tabIdx] >= state.scroll[tabIdx] + listHeight) {
		state.scroll[tabIdx] = state.selected[tabIdx] - listHeight + 1;
	}
	if (state.scroll[tabIdx] < 0) state.scroll[tabIdx] = 0;
}

function renderOverview(state, width, height) {
	const lines = [];
	const t = state.trust;
	const colW = Math.max(22, Math.floor((width - 4) / 4));
	const kpiCell = (label, value, color = C.cyan) =>
		fitLine(
			`${C.dim}${label}:${C.reset} ${color}${C.bold}${value}${C.reset}`,
			colW,
		);

	lines.push(
		`${C.bold}Trust Telemetry${C.reset}  ${C.dim}global verifyLoop=${state.config.verifyLoop} · events=${t.totalEvents}${C.reset}`,
	);
	lines.push(
		[
			kpiCell(
				"Stop Pass",
				fmtPct(t.stopPassRatePct),
				pctColor(t.stopPassRatePct),
			),
			kpiCell(
				"Evidence Cov",
				fmtPct(t.evidenceCoveragePct),
				pctColor(t.evidenceCoveragePct),
			),
			kpiCell("Review Catch", fmtPct(t.reviewCatchRatePct), C.magenta),
			kpiCell("Distill Save", fmtPct(t.distillationSavingsPct), C.green),
		].join(" "),
	);
	lines.push(
		[
			kpiCell(
				"Doom Loops",
				String(t.doomLoopCount),
				t.doomLoopCount > 0 ? C.yellow : C.green,
			),
			kpiCell(
				"Unverified",
				String(t.unverifiedStops),
				t.unverifiedStops > 0 ? C.red : C.green,
			),
			kpiCell(
				"Skip Review",
				String(t.skippedReviews),
				t.skippedReviews > 0 ? C.yellow : C.green,
			),
			kpiCell("Loop ON", fmtPct(t.verifyLoopOnPct), C.blue),
		].join(" "),
	);
	lines.push("");

	const hc = t.harnessCounts ?? { agy: 0, opencode: 0, cli: 0, legacy: 0 };
	lines.push(
		`${C.bold}Harness Split${C.reset}  ${C.cyan}agy=${hc.agy}${C.reset}  ${C.magenta}opencode=${hc.opencode}${C.reset}  ${C.blue}cli=${hc.cli}${C.reset}  ${C.dim}legacy=${hc.legacy}${C.reset}`,
	);
	const evCount = t.evidenceRuns ?? 0;
	lines.push(
		`${C.bold}Evidence Runs${C.reset}  total=${evCount}  ${C.green}pass=${t.evidencePassCount ?? 0}${C.reset}  ${C.red}fail=${t.evidenceFailCount ?? 0}${C.reset}  ${C.dim}stops=${t.stopEvaluated ?? 0} fails=${t.stopFailures ?? 0}${C.reset}`,
	);

	const trend = t.dailyTrend ?? [];
	if (trend.length > 0) {
		lines.push("");
		lines.push(
			`${C.bold}7d Trend${C.reset} (${trend[0].date}..${trend[trend.length - 1].date})  stops:${C.cyan}${sparkline(trend.map((d) => d.stops))}${C.reset}  fails:${C.red}${sparkline(trend.map((d) => d.failures))}${C.reset}  doom:${C.yellow}${sparkline(trend.map((d) => d.doomLoops))}${C.reset}  proof:${C.green}${sparkline(trend.map((d) => d.evidencePasses))}${C.reset}`,
		);
	}

	const ruleEntries = Object.entries(t.ruleCounts ?? {})
		.sort((a, b) => b[1] - a[1])
		.slice(0, 7);
	if (ruleEntries.length > 0) {
		lines.push("");
		lines.push(`${C.bold}Top Rule Hits${C.reset}`);
		const maxHits = ruleEntries[0][1];
		const barW = Math.max(10, Math.min(30, width - 38));
		for (const [rule, count] of ruleEntries) {
			lines.push(
				`  ${fitLine(rule, 24)} ${hBar(count, maxHits, barW, C.cyan)} ${count}`,
			);
		}
	}

	if (lines.length + 3 < height) {
		lines.push("");
		lines.push(`${C.bold}Guardrail Proposals${C.reset}`);
		for (const p of (state.proposals ?? []).slice(
			0,
			Math.max(1, height - lines.length),
		)) {
			lines.push(`  ${C.yellow}•${C.reset} ${p}`);
		}
	}

	return lines;
}

function renderSessions(state, width, height) {
	const list = getFilteredSessions(state);
	const listH = Math.max(4, Math.floor(height * 0.52));
	clampSelection(state, 1, list.length, listH);

	const mode = SESSION_FILTERS[state.sessionFilterIdx];
	const lines = [
		`${C.bold}Sessions${C.reset} (${list.length}/${state.sessions.length})  filter:${C.cyan}${mode}${C.reset}  query:${C.yellow}${state.sessionQuery || "*"}${C.reset}  ${C.dim}[t] toggle loop [f] filter [/] search [x] prune >14d${C.reset}`,
		`${C.dim}${fitLine("ID", 18)} ${fitLine("LOOP", 5)} ${fitLine("EDIT", 5)} ${fitLine("PROOF", 10)} ${fitLine("AGE", 5)} SPEC${C.reset}`,
	];

	if (list.length === 0) {
		lines.push(`${C.dim}  (no sessions match filter)${C.reset}`);
	} else {
		const slice = list.slice(state.scroll[1], state.scroll[1] + listH);
		for (let i = 0; i < slice.length; i++) {
			const s = slice[i];
			const idx = state.scroll[1] + i;
			const sel = idx === state.selected[1];
			const loop =
				s.loopEnabled === true ? "on" : s.loopEnabled === false ? "off" : "ask";
			const ev = evaluateEvidenceStatus(s);
			const proof = ev.latestPass
				? `${C.green}PASS${C.reset}`
				: ev.latestFail
					? `${C.red}FAIL${C.reset}`
					: ev.stalePass
						? `${C.yellow}STALE${C.reset}`
						: `${C.dim}none${C.reset}`;
			const edited = Array.isArray(s.editedFiles) ? s.editedFiles.length : 0;
			const spec =
				String(s.originalSpec ?? "")
					.replace(/\s+/g, " ")
					.trim() || "(no spec)";
			const row = `${fitLine(s.id ?? "?", 18)} ${fitLine(loop, 5)} ${fitLine(String(edited), 5)} ${fitLine(proof, 10)} ${fitLine(fmtAge(s.updatedAt), 5)} ${spec}`;
			lines.push(
				sel ? `${C.rev}${fitLine(stripAnsi(row), width)}${C.reset}` : row,
			);
		}
	}

	while (lines.length < listH + 2) lines.push("");
	lines.push(`${C.dim}${"─".repeat(Math.max(10, width))}${C.reset}`);

	const cur = list[state.selected[1]];
	if (cur) {
		const ev = evaluateEvidenceStatus(cur);
		lines.push(
			`${C.bold}Session ${cur.id}${C.reset}  model=${cur.parentModel || "?"}  rounds=${cur.rounds ?? 0}  proof=${ev.summary}`,
		);
		if (cur.lastStop) {
			lines.push(
				`  lastStop: round=${cur.lastStop.round} checks=${cur.lastStop.checksRun} fail=${cur.lastStop.failedChecks} reviewRan=${Boolean(cur.lastStop.reviewRan)} reviewIssues=${Boolean(cur.lastStop.reviewIssues)} evMissing=${Boolean(cur.lastStop.evidenceMissing)}`,
			);
		}
		if (Array.isArray(cur.editedFiles) && cur.editedFiles.length > 0) {
			lines.push(
				`  editedFiles (${cur.editedFiles.length}): ${cur.editedFiles
					.slice(0, 4)
					.map((f) => path.basename(f))
					.join(", ")}`,
			);
		}
		const runs = Array.isArray(cur.evidenceRuns)
			? cur.evidenceRuns.slice(-4).reverse()
			: [];
		if (runs.length > 0) {
			lines.push(`  ${C.bold}Evidence Runs:${C.reset}`);
			for (const r of runs) {
				const st = r.ok
					? `${C.green}PASS${C.reset}`
					: `${C.red}FAIL(${r.exitCode})${C.reset}`;
				lines.push(`    ${st} [${r.harness || "?"}] ${r.cmd}`);
			}
		}
	}
	return lines;
}

function renderTraces(state, width, height) {
	const list = getFilteredTraces(state);
	const listH = Math.max(5, Math.floor(height * 0.58));
	clampSelection(state, 2, list.length, listH);

	const phase = TRACE_PHASES[state.tracePhaseIdx];
	const lines = [
		`${C.bold}Traces${C.reset} (${list.length}/${state.traces.length} recent)  phase:${C.cyan}${phase}${C.reset}  query:${C.yellow}${state.traceQuery || "*"}${C.reset}  ${C.dim}[f] phase [/] search [p] pause${C.reset}`,
		`${C.dim}${fitLine("TIME", 9)} ${fitLine("HARN", 9)} ${fitLine("PHASE", 11)} ${fitLine("RULE/STATUS", 24)} DETAIL${C.reset}`,
	];

	if (list.length === 0) {
		lines.push(`${C.dim}  (no trace events match filter)${C.reset}`);
	} else {
		const slice = list.slice(state.scroll[2], state.scroll[2] + listH);
		for (let i = 0; i < slice.length; i++) {
			const ev = slice[i];
			const idx = state.scroll[2] + i;
			const sel = idx === state.selected[2];
			const time = typeof ev.ts === "string" ? ev.ts.slice(11, 19) : "??:??:??";
			const harn = ev.harness || "legacy";
			const badge =
				ev.rule ||
				(ev.ok === false
					? "FAIL"
					: ev.decision || (ev.reviewIssues ? "review-hit" : "ok"));
			const detail =
				ev.error ||
				ev.cmd ||
				ev.file ||
				ev.reason ||
				(ev.phase === "shaped-run"
					? `raw=${ev.rawBytes} shaped=${ev.shapedBytes} exit=${ev.exitCode}`
					: "");
			const row = `${fitLine(time, 9)} ${fitLine(harn, 9)} ${fitLine(ev.phase ?? "?", 11)} ${fitLine(badge, 24)} ${detail}`;
			lines.push(sel ? `${C.rev}${fitLine(row, width)}${C.reset}` : row);
		}
	}

	while (lines.length < listH + 2) lines.push("");
	lines.push(`${C.dim}${"─".repeat(Math.max(10, width))}${C.reset}`);
	const cur = list[state.selected[2]];
	if (cur) {
		lines.push(`${C.bold}Selected Event:${C.reset}`);
		for (const ln of JSON.stringify(cur, null, 2)
			.split("\n")
			.slice(0, Math.max(2, height - lines.length))) {
			lines.push(`  ${ln}`);
		}
	}
	return lines;
}

function renderEvals(state, width, height) {
	const lines = [
		`${C.bold}Evals & Failure Fixtures${C.reset} (${state.fixtures.length})  ${C.dim}[e] eval [E] eval--llm [b] feedback [B] analyze [d] delete [o] output${C.reset}`,
	];

	if (state.evalShowOutput || state.evalOutputLines.length > 0) {
		if (state.evalShowOutput) {
			lines.push(
				`${C.bold}${state.evalOutputTitle || "Command Output"}${C.reset} ${state.evalRunning ? `${C.yellow}(running...)${C.reset}` : `${C.green}(done)${C.reset}`}`,
			);
			lines.push(`${C.dim}${"─".repeat(Math.max(10, width))}${C.reset}`);
			const viewH = Math.max(4, height - 4);
			clampSelection(state, 3, state.evalOutputLines.length, viewH);
			const slice = state.evalOutputLines.slice(
				state.scroll[3],
				state.scroll[3] + viewH,
			);
			for (const ln of slice) lines.push(ln);
			return lines;
		}
	}

	const listH = Math.max(4, Math.floor(height * 0.52));
	clampSelection(state, 3, state.fixtures.length, listH);
	lines.push(
		`${C.dim}${fitLine("FILE", 28)} ${fitLine("KIND", 20)} ${fitLine("CAPTURED", 12)} KEY${C.reset}`,
	);

	if (state.fixtures.length === 0) {
		lines.push(`${C.dim}  (no captured failure fixtures)${C.reset}`);
	} else {
		const slice = state.fixtures.slice(
			state.scroll[3],
			state.scroll[3] + listH,
		);
		for (let i = 0; i < slice.length; i++) {
			const f = slice[i];
			const idx = state.scroll[3] + i;
			const sel = idx === state.selected[3];
			const cap = String(f.capturedAt ?? "").slice(0, 10) || "?";
			const row = `${fitLine(f.file, 28)} ${fitLine(f.kind ?? "?", 20)} ${fitLine(cap, 12)} ${f.key ?? ""}`;
			lines.push(sel ? `${C.rev}${fitLine(row, width)}${C.reset}` : row);
		}
	}

	while (lines.length < listH + 2) lines.push("");
	lines.push(`${C.dim}${"─".repeat(Math.max(10, width))}${C.reset}`);

	if (state.evalRunning) {
		lines.push(
			`${C.yellow}Running ${state.evalOutputTitle}... (press [o] to view output)${C.reset}`,
		);
	} else if (state.fixtures[state.selected[3]]) {
		const cur = state.fixtures[state.selected[3]];
		const preview = { ...cur };
		delete preview.path;
		for (const ln of JSON.stringify(preview, null, 2)
			.split("\n")
			.slice(0, Math.max(2, height - lines.length))) {
			lines.push(`  ${ln}`);
		}
	}
	return lines;
}

function renderConfig(state, width, height) {
	const lines = [
		`${C.bold}Config & Tooling${C.reset}  ${C.dim}[enter/+/-] edit (auto-save) [g] blast-radius [r] refresh${C.reset}`,
	];
	clampSelection(state, 4, CONFIG_FIELDS.length, CONFIG_FIELDS.length);

	for (let i = 0; i < CONFIG_FIELDS.length; i++) {
		const f = CONFIG_FIELDS[i];
		const sel = i === state.selected[4];
		const val = state.config[f.key];
		const row = `  ${fitLine(f.label, 24)} ${C.cyan}${String(val)}${C.reset}`;
		lines.push(
			sel ? `${C.rev}${fitLine(stripAnsi(row), width)}${C.reset}` : row,
		);
	}

	lines.push("");
	lines.push(`${C.bold}Environment${C.reset}`);
	const flag = (ok) =>
		ok ? `${C.green}ok${C.reset}` : `${C.red}missing${C.reset}`;
	const b = state.env.bins ?? {};
	const p = state.env.plugins ?? {};
	lines.push(
		`  bins: agy=${flag(b.agy)}  opencode=${flag(b.opencode)}  tokensave=${flag(b.tokensave)}  rtk=${flag(b.rtk)}`,
	);
	lines.push(
		`  plugins: agy=${flag(p.agyPlugin)}  opencode=${flag(p.opencodePlugin)}  agents.md=${flag(p.trustRule)}`,
	);

	const tools = state.env.tools ?? [];
	lines.push(
		`  micro-tools (.flint-tools/): ${tools.length > 0 ? tools.map((t) => t.name).join(", ") : "(none)"}`,
	);

	if (state.blastResult && lines.length + 2 < height) {
		lines.push("");
		lines.push(`${C.bold}Blast Radius: ${state.blastResult.target}${C.reset}`);
		const coupled = state.blastResult.coupled ?? [];
		if (coupled.length === 0) {
			lines.push(`  ${C.dim}(no strongly coupled files found)${C.reset}`);
		} else {
			for (const c of coupled.slice(0, Math.max(1, height - lines.length))) {
				lines.push(`  - ${c.file} (${Math.round((c.ratio ?? 0) * 100)}%)`);
			}
		}
	}

	return lines;
}

export function renderFrame(state, width = 100, height = 30) {
	const w = Math.max(40, width);
	const h = Math.max(12, height);
	const bodyH = h - 4;

	const tabsBar = TABS.map((name, i) => {
		const label = ` ${i + 1}:${name} `;
		return i === state.tab
			? `${C.rev}${C.bold}${label}${C.reset}`
			: `${C.dim}${label}${C.reset}`;
	}).join(" ");
	const statusBadge = state.paused
		? `${C.yellow}PAUSED${C.reset}`
		: `${C.green}LIVE${C.reset}`;
	const headerLeft = `${C.bold}${C.cyan}flint-harness${C.reset}  ${tabsBar}`;
	const headerRight = `${statusBadge} ${C.dim}${state.lastRefresh}${C.reset}`;
	const gap = Math.max(1, w - visibleLen(headerLeft) - visibleLen(headerRight));
	const header = fitLine(`${headerLeft}${" ".repeat(gap)}${headerRight}`, w);
	const sep = `${C.dim}${"─".repeat(w)}${C.reset}`;

	let body;
	if (state.tab === 0) body = renderOverview(state, w, bodyH);
	else if (state.tab === 1) body = renderSessions(state, w, bodyH);
	else if (state.tab === 2) body = renderTraces(state, w, bodyH);
	else if (state.tab === 3) body = renderEvals(state, w, bodyH);
	else body = renderConfig(state, w, bodyH);

	const bodyLines = body.slice(0, bodyH).map((l) => fitLine(l, w));
	while (bodyLines.length < bodyH) bodyLines.push(" ".repeat(w));

	let footer;
	if (state.confirm) {
		footer = `${C.yellow}${C.bold}${state.confirm.prompt} [y/N]${C.reset}`;
	} else if (state.inputMode) {
		footer = `${C.cyan}${state.inputMode.label}: ${C.reset}${state.inputBuffer}█`;
	} else if (state.toast && Date.now() - state.toastAt < 4000) {
		footer = `${C.green}${state.toast}${C.reset}`;
	} else {
		footer = `${C.dim}1-5/Tab tabs · j/k move · p/space pause · r refresh · q quit${C.reset}`;
	}

	return [header, sep, ...bodyLines, sep, fitLine(footer, w)].join("\n");
}

function setToast(state, msg) {
	state.toast = msg;
	state.toastAt = Date.now();
}

function stepConfigField(state, delta) {
	const field = CONFIG_FIELDS[state.selected[4]];
	if (!field) return;
	const cur = state.config[field.key];
	let next = cur;
	if (field.type === "enum") {
		const idx = Math.max(0, field.values.indexOf(cur));
		next =
			field.values[
				(idx + (delta >= 0 ? 1 : field.values.length - 1)) % field.values.length
			];
	} else if (field.type === "int") {
		next = Math.min(
			field.max,
			Math.max(field.min, Number(cur) + delta * field.step),
		);
	} else if (field.type === "float") {
		next = Number(
			Math.min(
				field.max,
				Math.max(field.min, Number(cur) + delta * field.step),
			).toFixed(2),
		);
	}
	state.config = saveConfig({ [field.key]: next });
	setToast(state, `Saved ${field.key}=${next}`);
}

function runAsyncCli(state, title, args, onRedraw) {
	if (state.evalRunning) {
		setToast(state, "Another command is already running");
		return;
	}
	state.evalRunning = true;
	state.evalShowOutput = true;
	state.evalOutputTitle = title;
	state.evalOutputLines = [`Running: flint-harness ${args.join(" ")} ...`];
	state.selected[3] = 0;
	state.scroll[3] = 0;

	const cliPath = path.join(
		path.dirname(new URL(import.meta.url).pathname),
		"cli.mjs",
	);
	const child = spawn("node", [cliPath, ...args], {
		cwd: state.cwd,
		env: { ...process.env },
		stdio: ["ignore", "pipe", "pipe"],
	});

	let buf = "";
	const append = (chunk) => {
		buf += chunk.toString("utf8");
		state.evalOutputLines = buf.split("\n").slice(-500);
		onRedraw();
	};
	child.stdout.on("data", append);
	child.stderr.on("data", append);
	child.on("close", (code) => {
		state.evalRunning = false;
		setToast(state, `${title} finished (exit ${code ?? 0})`);
		loadSnapshot(state, false);
		onRedraw();
	});
	child.on("error", (err) => {
		state.evalRunning = false;
		state.evalOutputLines = [String(err.message ?? err)];
		setToast(state, `${title} failed`);
		onRedraw();
	});
}

export async function startTui(opts = {}) {
	const state = createInitialState(opts);
	loadSnapshot(state, true);

	let closed = false;
	const render = () => {
		if (closed) return;
		const cols = process.stdout.columns || 100;
		const rows = process.stdout.rows || 30;
		process.stdout.write(`\x1b[H${renderFrame(state, cols, rows)}`);
	};

	const timer = setInterval(() => {
		if (state.paused || state.confirm || state.inputMode || state.evalRunning)
			return;
		loadSnapshot(state, false);
		render();
	}, 2000);

	const cleanup = () => {
		if (closed) return;
		closed = true;
		clearInterval(timer);
		process.stdout.off("resize", render);
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		if (process.stdin.isTTY) {
			try {
				process.stdin.setRawMode(false);
			} catch {
				// Ignore teardown error
			}
		}
		process.stdin.pause();
		process.stdout.write("\x1b[?25h\x1b[?1049l");
	};

	let resolveDone;
	const donePromise = new Promise((resolve) => {
		resolveDone = resolve;
	});

	const finish = () => {
		cleanup();
		resolveDone();
	};

	const onSignal = () => {
		finish();
	};

	process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
	if (process.stdin.isTTY) process.stdin.setRawMode(true);
	process.stdin.resume();
	process.stdin.setEncoding("utf8");
	process.stdout.on("resize", render);
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	render();

	process.stdin.on("data", (chunk) => {
		const key = String(chunk);

		if (key === "\x03") {
			finish();
			return;
		}

		if (state.confirm) {
			if (key === "y" || key === "Y") {
				const fn = state.confirm.onConfirm;
				state.confirm = null;
				fn();
			} else if (key === "n" || key === "N" || key === "\x1b" || key === "\r") {
				state.confirm = null;
				setToast(state, "Cancelled");
			}
			render();
			return;
		}

		if (state.inputMode) {
			if (key === "\x1b") {
				state.inputMode = null;
				state.inputBuffer = "";
			} else if (key === "\r" || key === "\n") {
				const val = state.inputBuffer;
				const fn = state.inputMode.onSubmit;
				state.inputMode = null;
				state.inputBuffer = "";
				fn(val);
			} else if (key === "\x7f" || key === "\b") {
				state.inputBuffer = state.inputBuffer.slice(0, -1);
			} else if (key.length === 1 && key >= " ") {
				state.inputBuffer += key;
			}
			render();
			return;
		}

		if (key === "q") {
			finish();
			return;
		}
		if (key >= "1" && key <= "5") {
			state.tab = Number(key) - 1;
			render();
			return;
		}
		if (key === "\t" || key === "l" || key === "\x1b[C") {
			if (state.tab === 4 && (key === "l" || key === "\x1b[C")) {
				stepConfigField(state, 1);
			} else {
				state.tab = (state.tab + 1) % TABS.length;
			}
			render();
			return;
		}
		if (key === "\x1b[Z" || key === "h" || key === "\x1b[D") {
			if (state.tab === 4 && (key === "h" || key === "\x1b[D")) {
				stepConfigField(state, -1);
			} else {
				state.tab = (state.tab + TABS.length - 1) % TABS.length;
			}
			render();
			return;
		}
		if (key === "p" || key === " ") {
			state.paused = !state.paused;
			setToast(
				state,
				state.paused ? "Auto-refresh paused" : "Auto-refresh resumed",
			);
			render();
			return;
		}
		if (key === "r") {
			loadSnapshot(state, true);
			setToast(state, "Refreshed");
			render();
			return;
		}
		if (key === "j" || key === "\x1b[B") {
			state.selected[state.tab] += 1;
			render();
			return;
		}
		if (key === "k" || key === "\x1b[A") {
			state.selected[state.tab] = Math.max(0, state.selected[state.tab] - 1);
			render();
			return;
		}

		if (state.tab === 1) {
			const list = getFilteredSessions(state);
			const cur = list[state.selected[1]];
			if (key === "f") {
				state.sessionFilterIdx =
					(state.sessionFilterIdx + 1) % SESSION_FILTERS.length;
				state.selected[1] = 0;
				state.scroll[1] = 0;
			} else if (key === "/") {
				state.inputMode = {
					label: "Filter sessions",
					onSubmit: (v) => {
						state.sessionQuery = v.trim();
						state.selected[1] = 0;
						state.scroll[1] = 0;
					},
				};
				state.inputBuffer = state.sessionQuery;
			} else if (key === "t" && cur) {
				const next =
					cur.loopEnabled === null
						? true
						: cur.loopEnabled === true
							? false
							: null;
				cur.loopEnabled = next;
				cur.loopPrompted = next !== null;
				saveSession(cur);
				setToast(
					state,
					`Session ${cur.id} loop=${next === true ? "on" : next === false ? "off" : "ask"}`,
				);
			} else if (key === "x") {
				state.confirm = {
					prompt: "Prune sessions older than 14 days?",
					onConfirm: () => {
						const res = pruneOldSessions(14);
						loadSnapshot(state, false);
						setToast(state, `Pruned ${res.removed} old session(s)`);
					},
				};
			}
			render();
			return;
		}

		if (state.tab === 2) {
			if (key === "f") {
				state.tracePhaseIdx = (state.tracePhaseIdx + 1) % TRACE_PHASES.length;
				state.selected[2] = 0;
				state.scroll[2] = 0;
			} else if (key === "/") {
				state.inputMode = {
					label: "Filter traces",
					onSubmit: (v) => {
						state.traceQuery = v.trim();
						state.selected[2] = 0;
						state.scroll[2] = 0;
					},
				};
				state.inputBuffer = state.traceQuery;
			}
			render();
			return;
		}

		if (state.tab === 3) {
			if (key === "o") {
				state.evalShowOutput = !state.evalShowOutput;
				state.selected[3] = 0;
				state.scroll[3] = 0;
			} else if (key === "e") {
				runAsyncCli(state, "eval", ["eval"], render);
			} else if (key === "E") {
				state.confirm = {
					prompt: "Run LLM replay eval (costs tokens)?",
					onConfirm: () =>
						runAsyncCli(state, "eval --llm", ["eval", "--llm"], render),
				};
			} else if (key === "b") {
				runAsyncCli(state, "feedback", ["feedback"], render);
			} else if (key === "B") {
				state.confirm = {
					prompt: "Run LLM feedback --analyze (costs tokens)?",
					onConfirm: () =>
						runAsyncCli(
							state,
							"feedback --analyze",
							["feedback", "--analyze"],
							render,
						),
				};
			} else if (key === "d" && state.fixtures[state.selected[3]]) {
				const cur = state.fixtures[state.selected[3]];
				state.confirm = {
					prompt: `Delete fixture ${cur.file}?`,
					onConfirm: () => {
						deleteFailureFixture(cur.file);
						loadSnapshot(state, false);
						setToast(state, `Deleted ${cur.file}`);
					},
				};
			}
			render();
			return;
		}

		if (state.tab === 4) {
			if (key === "\r" || key === "+" || key === "=") {
				stepConfigField(state, 1);
			} else if (key === "-") {
				stepConfigField(state, -1);
			} else if (key === "g") {
				state.inputMode = {
					label: "Blast-radius file path",
					onSubmit: (v) => {
						const target = v.trim();
						if (!target) return;
						try {
							const res = queryBlastRadius(state.cwd, target);
							state.blastResult = { target, ...res };
							setToast(state, `Blast radius loaded for ${target}`);
						} catch (err) {
							setToast(state, `Error: ${err.message}`);
						}
					},
				};
				state.inputBuffer = "";
			}
			render();
		}
	});

	await donePromise;
}
