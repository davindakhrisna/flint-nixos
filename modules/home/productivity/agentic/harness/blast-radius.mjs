import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureDir, PATHS } from "./state.mjs";

function git(cwd, args) {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: 8000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return "";
	}
}

function buildGraph(repoRoot, maxCommits = 300) {
	const raw = git(repoRoot, [
		"log",
		`-${maxCommits}`,
		"--no-merges",
		"--name-only",
		"--pretty=format:__COMMIT__",
	]);
	if (!raw) return { fileCounts: {}, pairs: {} };

	const fileCounts = {};
	const pairs = {};

	for (const block of raw.split("__COMMIT__")) {
		const files = Array.from(
			new Set(
				block
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean),
			),
		);
		// Skip huge bulk/refactor commits that skew co-change signal
		if (files.length < 2 || files.length > 25) continue;

		for (const f of files) {
			fileCounts[f] = (fileCounts[f] ?? 0) + 1;
		}
		for (let i = 0; i < files.length; i++) {
			const a = files[i];
			if (!pairs[a]) pairs[a] = {};
			for (let j = 0; j < files.length; j++) {
				if (i === j) continue;
				const b = files[j];
				pairs[a][b] = (pairs[a][b] ?? 0) + 1;
			}
		}
	}
	return { fileCounts, pairs };
}

export function getCochangeGraph(cwd, maxCommits = 300) {
	const repoRoot = git(cwd, ["rev-parse", "--show-toplevel"]);
	if (!repoRoot) return null;

	const headSha = git(repoRoot, ["rev-parse", "HEAD"]) || "unborn";
	const key = crypto
		.createHash("sha256")
		.update(`${repoRoot}:${headSha}`)
		.digest("hex")
		.slice(0, 16);
	const cacheFile = path.join(PATHS.cochangeDir, `${key}.json`);

	try {
		if (fs.existsSync(cacheFile)) {
			return {
				repoRoot,
				...JSON.parse(fs.readFileSync(cacheFile, "utf8")),
			};
		}
	} catch {
		// Rebuild on cache corruption
	}

	const graph = buildGraph(repoRoot, maxCommits);
	try {
		ensureDir(PATHS.cochangeDir);
		fs.writeFileSync(cacheFile, JSON.stringify(graph), "utf8");
	} catch {
		// Ignore cache write errors
	}
	return { repoRoot, ...graph };
}

export function queryBlastRadius(cwd, targetFile, opts = {}) {
	const minCoupling = opts.minCoupling ?? 0.4;
	const maxItems = opts.maxItems ?? 5;
	const graph = getCochangeGraph(cwd);
	if (!graph) return { file: targetFile, coupled: [] };

	const abs = path.resolve(cwd, targetFile);
	const rel = path.relative(graph.repoRoot, abs).split(path.sep).join("/");
	const total = graph.fileCounts[rel] ?? 0;
	if (total < 2) return { file: rel, commits: total, coupled: [] };

	const neighbors = graph.pairs[rel] ?? {};
	const coupled = Object.entries(neighbors)
		.map(([file, coCount]) => ({
			file,
			coCount,
			coupling: Number((coCount / total).toFixed(2)),
			exists: fs.existsSync(path.join(graph.repoRoot, file)),
		}))
		.filter(
			(item) =>
				item.exists && item.coCount >= 2 && item.coupling >= minCoupling,
		)
		.sort((a, b) => b.coupling - a.coupling || b.coCount - a.coCount)
		.slice(0, maxItems);

	return { file: rel, commits: total, coupled };
}

export function formatBlastRadiusHint(cwd, targetFile, minCoupling = 0.4) {
	const res = queryBlastRadius(cwd, targetFile, {
		minCoupling,
		maxItems: 4,
	});
	if (res.coupled.length === 0) return "";
	const list = res.coupled
		.map((c) => `${c.file} (${Math.round(c.coupling * 100)}%)`)
		.join(", ");
	return `Blast-radius (${res.file}): historically co-changes with ${list}`;
}
