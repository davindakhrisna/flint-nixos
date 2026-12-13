import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_SNAPSHOTS = 100;
const SNAPSHOT_ID_RE = /^[0-9]+-[a-f0-9]+(?:-[a-f0-9]+)?$/i;

function isRegularFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function lineHash(line: string): string {
	return crypto
		.createHash("sha256")
		.update(line.trim())
		.digest("hex")
		.slice(0, 4);
}

function historyDir(): string {
	const dir = path.join(os.homedir(), ".pi", "agent", "hashline-history");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function saveSnapshot(filePath: string, content: string): string {
	const dir = historyDir();
	const slug = crypto
		.createHash("sha256")
		.update(filePath)
		.digest("hex")
		.slice(0, 12);
	const stamp = Date.now();
	const nonce = crypto.randomBytes(3).toString("hex");
	const snapId = `${stamp}-${nonce}-${slug}`;
	const metaPath = path.join(dir, `${snapId}.json`);
	fs.writeFileSync(
		metaPath,
		JSON.stringify({ filePath, timestamp: stamp, content }),
		"utf8",
	);

	const files = fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.reverse();
	for (const old of files.slice(MAX_SNAPSHOTS)) {
		try {
			fs.unlinkSync(path.join(dir, old));
		} catch {
			// Ignore unlink race
		}
	}
	return snapId;
}

function listSnapshots(
	filterPath?: string,
	maxResults = 15,
): Array<{ id: string; filePath: string; timestamp: number }> {
	const dir = historyDir();
	const files = fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.reverse();
	const items: Array<{ id: string; filePath: string; timestamp: number }> = [];
	for (const f of files) {
		if (items.length >= maxResults) break;
		try {
			const data = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as {
				filePath: string;
				timestamp: number;
			};
			if (!filterPath || data.filePath === filterPath) {
				items.push({
					id: f.replace(/\.json$/, ""),
					filePath: data.filePath,
					timestamp: data.timestamp,
				});
			}
		} catch {
			// Ignore corrupt snapshot
		}
	}
	return items;
}

function restoreSnapshot(snapshotId: string): { filePath: string } {
	if (!SNAPSHOT_ID_RE.test(snapshotId)) {
		throw new Error(`Invalid snapshot ID: ${snapshotId}`);
	}
	const dir = path.resolve(historyDir());
	const snapFile = path.resolve(dir, `${snapshotId}.json`);
	if (!snapFile.startsWith(`${dir}${path.sep}`) || !isRegularFile(snapFile)) {
		throw new Error(`Snapshot not found: ${snapshotId}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(snapFile, "utf8"));
	} catch {
		throw new Error(`Corrupt snapshot file: ${snapshotId}`);
	}

	const data = parsed as { filePath?: unknown; content?: unknown };
	if (typeof data.filePath !== "string" || typeof data.content !== "string") {
		throw new Error(`Invalid snapshot payload: ${snapshotId}`);
	}
	fs.writeFileSync(data.filePath, data.content, "utf8");
	return { filePath: data.filePath };
}

const hashlineReadTool = defineTool({
	name: "hashline_read",
	label: "Hashline Read",
	description:
		"Read a file or line range with L<num>:<hash> anchors for safe hashline_edit.",
	parameters: Type.Object({
		path: Type.String({ description: "File path" }),
		offset: Type.Optional(
			Type.Number({ description: "1-based start line (default 1)" }),
		),
		limit: Type.Optional(
			Type.Number({ description: "Max lines to return (default 80, max 150)" }),
		),
	}),
	async execute(_id, params, _signal, _onUpdate, ctx) {
		const abs = path.resolve(ctx.cwd, params.path);
		if (!isRegularFile(abs)) {
			throw new Error(`File not found or not a regular file: ${abs}`);
		}
		const lines = fs.readFileSync(abs, "utf8").split("\n");
		const start = Math.max(params.offset ?? 1, 1);
		const limit = Math.min(Math.max(params.limit ?? 80, 1), 150);
		const end = Math.min(start + limit - 1, lines.length);
		const out: string[] = [];
		for (let i = start; i <= end; i++) {
			const text = lines[i - 1] ?? "";
			out.push(`L${i}:${lineHash(text)} | ${text}`);
		}
		return {
			content: [
				{
					type: "text",
					text: `Showing lines ${start}-${end} of ${lines.length}\n${out.join("\n")}`,
				},
			],
			details: { path: abs, start, end, total: lines.length },
		};
	},
});

const hashlineEditTool = defineTool({
	name: "hashline_edit",
	label: "Hashline Edit",
	description:
		"Apply hash-verified line-range edits to a file and save a revertable snapshot.",
	parameters: Type.Object({
		path: Type.String({ description: "File path" }),
		edits: Type.Array(
			Type.Object({
				startLine: Type.Number({ description: "1-based start line" }),
				startHash: Type.String({
					description: "4-char hash of startLine from hashline_read",
				}),
				endLine: Type.Optional(
					Type.Number({
						description: "1-based inclusive end line (defaults to startLine)",
					}),
				),
				endHash: Type.Optional(
					Type.String({
						description: "4-char hash of endLine (defaults to startHash)",
					}),
				),
				newText: Type.String({
					description:
						"Replacement text for the line range (can be multi-line or empty to delete unless deleteLines=false)",
				}),
				deleteLines: Type.Optional(
					Type.Boolean({
						description:
							"When newText is empty, delete lines (default true) or replace with a blank line (false)",
					}),
				),
			}),
		),
	}),
	async execute(_id, params, _signal, _onUpdate, ctx) {
		const abs = path.resolve(ctx.cwd, params.path);
		if (!isRegularFile(abs)) {
			throw new Error(`File not found or not a regular file: ${abs}`);
		}
		const raw = fs.readFileSync(abs, "utf8");
		const lines = raw.split("\n");

		const normalized = params.edits.map((e) => ({
			startLine: e.startLine,
			endLine: e.endLine ?? e.startLine,
			startHash: e.startHash,
			endHash: e.endHash ?? e.startHash,
			newText: e.newText,
			deleteLines: e.deleteLines ?? true,
		}));

		for (const e of normalized) {
			if (
				e.startLine < 1 ||
				e.endLine < e.startLine ||
				e.endLine > lines.length
			) {
				throw new Error(
					`Invalid line range ${e.startLine}-${e.endLine} (file has ${lines.length} lines)`,
				);
			}
			const actualStart = lineHash(lines[e.startLine - 1]);
			if (actualStart !== e.startHash) {
				throw new Error(
					`Hash mismatch at L${e.startLine}: expected ${e.startHash}, got ${actualStart}. Re-read with hashline_read.`,
				);
			}
			const actualEnd = lineHash(lines[e.endLine - 1]);
			if (actualEnd !== e.endHash) {
				throw new Error(
					`Hash mismatch at L${e.endLine}: expected ${e.endHash}, got ${actualEnd}. Re-read with hashline_read.`,
				);
			}
		}

		// Reject overlapping edit ranges before mutating the buffer
		const sortedAsc = [...normalized].sort((a, b) => a.startLine - b.startLine);
		for (let i = 1; i < sortedAsc.length; i++) {
			const prev = sortedAsc[i - 1];
			const curr = sortedAsc[i];
			if (prev.endLine >= curr.startLine) {
				throw new Error(
					`Overlapping edit ranges: L${prev.startLine}-${prev.endLine} and L${curr.startLine}-${curr.endLine}`,
				);
			}
		}

		const snapId = saveSnapshot(abs, raw);
		for (let i = sortedAsc.length - 1; i >= 0; i--) {
			const e = sortedAsc[i];
			const replacement =
				e.newText === "" && e.deleteLines ? [] : e.newText.split("\n");
			lines.splice(
				e.startLine - 1,
				e.endLine - e.startLine + 1,
				...replacement,
			);
		}
		fs.writeFileSync(abs, lines.join("\n"), "utf8");

		return {
			content: [
				{
					type: "text",
					text: `Applied ${params.edits.length} hash-verified edit(s) to ${abs}. Snapshot: ${snapId}`,
				},
			],
			details: { path: abs, snapshotId: snapId },
		};
	},
});

const hashlineRevertTool = defineTool({
	name: "hashline_revert",
	label: "Hashline Revert",
	description: "List or restore previous hashline_edit snapshots for a file.",
	parameters: Type.Object({
		path: Type.Optional(
			Type.String({ description: "Optional file path to filter snapshots" }),
		),
		snapshotId: Type.Optional(
			Type.String({
				description: "Snapshot ID to restore. Omit to list recent snapshots.",
			}),
		),
	}),
	async execute(_id, params, _signal, _onUpdate, ctx) {
		const abs = params.path ? path.resolve(ctx.cwd, params.path) : undefined;
		if (!params.snapshotId) {
			const snaps = listSnapshots(abs, 15);
			if (!snaps.length) {
				return {
					content: [{ type: "text", text: "No snapshots found." }],
					details: {},
				};
			}
			const text = snaps
				.map(
					(s) =>
						`- ${s.id}  ${new Date(s.timestamp).toISOString()}  ${s.filePath}`,
				)
				.join("\n");
			return {
				content: [{ type: "text", text: `Recent snapshots:\n${text}` }],
				details: { count: snaps.length },
			};
		}
		const { filePath } = restoreSnapshot(params.snapshotId);
		return {
			content: [
				{
					type: "text",
					text: `Restored ${filePath} from snapshot ${params.snapshotId}`,
				},
			],
			details: { path: filePath, snapshotId: params.snapshotId },
		};
	},
});

export default function hashlineExtension(pi: ExtensionAPI) {
	pi.registerTool(hashlineReadTool);
	pi.registerTool(hashlineEditTool);
	pi.registerTool(hashlineRevertTool);

	pi.registerCommand("revert", {
		description:
			"List or restore a hashline_edit snapshot (/revert [snapshotId])",
		handler: async (args, ctx) => {
			const id = args.trim();
			if (!id) {
				const snaps = listSnapshots(undefined, 10);
				const msg = snaps.length
					? snaps
							.map(
								(s) =>
									`${s.id} -> ${s.filePath} (${new Date(s.timestamp).toLocaleTimeString()})`,
							)
							.join("\n")
					: "No hashline snapshots yet.";
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				return;
			}
			try {
				const { filePath } = restoreSnapshot(id);
				if (ctx.hasUI) ctx.ui.notify(`Restored ${filePath} from ${id}`, "info");
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (ctx.hasUI) ctx.ui.notify(msg, "error");
			}
		},
	});
}
