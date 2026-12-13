import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

const PROTECTED_PATTERNS = [
	/tsconfig.*\.json$/i,
	/^biome\.jsonc?$/i,
	/^\.eslintrc/i,
	/ruff\.toml$/i,
	/selene\.toml$/i,
	/statix\.toml$/i,
];

const SUPPRESSION_RE =
	/@ts-ignore|@ts-expect-error|eslint-disable|#\s*type:\s*ignore|--\s*selene:\s*allow|#\s*statix\s*ignore/;

const DESTRUCTIVE_BASH_PATTERNS = [
	/\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+-[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*\s+-[a-zA-Z]*[rR]|-[a-zA-Z]*(?:[rR][a-zA-Z]*f|f[a-zA-Z]*[rR])[a-zA-Z]*|--(?:recursive|force)(?:\s+--(?:recursive|force))?)\b[\s\S]*?(?:^|\s)(?:\/\*?|~\/?|\$HOME\/?|\$\{HOME\}\/?)(?=$|\s|;|&&|\|\||\|)/,
	/\bgit\s+reset\s+--hard\b/,
	/\bgit\s+push\b[^\n;|&]*(?:--force(?:-with-lease)?|\s-f(?:\s|$))/,
];

function isRegularFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function exceedsLineLimit(filePath: string, maxLines: number): boolean {
	if (!isRegularFile(filePath)) return false;
	const fd = fs.openSync(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(8192);
		let newlines = 0;
		let totalBytes = 0;
		let lastByte = 0;
		let bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
		while (bytesRead > 0) {
			totalBytes += bytesRead;
			lastByte = buf[bytesRead - 1];
			for (let i = 0; i < bytesRead; i++) {
				if (buf[i] === 10) {
					newlines++;
					if (newlines > maxLines) return true;
				}
			}
			bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
		}
		if (totalBytes === 0) return false;
		const lineCount = lastByte === 10 ? newlines : newlines + 1;
		return lineCount > maxLines;
	} finally {
		fs.closeSync(fd);
	}
}

function hasAncestorFile(startDir: string, fileName: string): boolean {
	let dir = startDir;
	while (true) {
		if (fs.existsSync(path.join(dir, fileName))) return true;
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

function extractAddedText(input: Record<string, unknown>): string {
	const parts: string[] = [];
	if (typeof input.content === "string") parts.push(input.content);
	if (typeof input.newText === "string") parts.push(input.newText);
	if (Array.isArray(input.edits)) {
		for (const e of input.edits) {
			if (
				e &&
				typeof e === "object" &&
				typeof (e as { newText?: unknown }).newText === "string"
			) {
				parts.push((e as { newText: string }).newText);
			}
		}
	}
	return parts.join("\n");
}

async function runCmd(
	cmd: string,
	args: string[],
	signal?: AbortSignal,
): Promise<{ ok: boolean; out: string }> {
	try {
		await execFileAsync(cmd, args, {
			encoding: "utf8",
			timeout: 30000,
			signal,
		});
		return { ok: true, out: "" };
	} catch (err) {
		const e = err as { stdout?: string; stderr?: string; message?: string };
		const out =
			[e.stdout, e.stderr].filter(Boolean).join("\n").trim() ||
			e.message ||
			"command failed";
		return { ok: false, out };
	}
}

export default function hooksExtension(pi: ExtensionAPI) {
	// PreHook
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash") {
			const cmd = String(event.input.command ?? "");
			if (DESTRUCTIVE_BASH_PATTERNS.some((re) => re.test(cmd))) {
				return {
					block: true,
					reason: `PreHook blocked destructive bash command: ${cmd}`,
				};
			}
			return undefined;
		}

		if (event.toolName === "read") {
			const rawPath = String(event.input.path ?? "");
			if (!rawPath) return undefined;
			const abs = path.resolve(ctx.cwd, rawPath);
			if (exceedsLineLimit(abs, 150)) {
				const limit = Number(event.input.limit ?? 0);
				if (!Number.isFinite(limit) || limit <= 0 || limit > 150) {
					return {
						block: true,
						reason: `PreHook: ${rawPath} is >150 lines. Pass offset + limit (<=150), or use hashline_read / lsp / mcp_exec.`,
					};
				}
			}
			return undefined;
		}

		if (
			event.toolName === "write" ||
			event.toolName === "edit" ||
			event.toolName === "hashline_edit"
		) {
			const rawPath = String(event.input.path ?? "");
			const base = path.basename(rawPath);
			if (PROTECTED_PATTERNS.some((re) => re.test(base))) {
				return {
					block: true,
					reason: `PreHook: Modifying ${base} is forbidden. Fix the underlying code instead.`,
				};
			}
			const added = extractAddedText(event.input as Record<string, unknown>);
			if (SUPPRESSION_RE.test(added)) {
				return {
					block: true,
					reason: "PreHook: Suppression directives are banned.",
				};
			}
		}

		return undefined;
	});

	// PostHook
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) return undefined;
		if (
			event.toolName !== "write" &&
			event.toolName !== "edit" &&
			event.toolName !== "hashline_edit"
		) {
			return undefined;
		}
		const rawPath = String(event.input.path ?? "");
		if (!rawPath) return undefined;
		const abs = path.resolve(ctx.cwd, rawPath);
		if (!isRegularFile(abs)) return undefined;

		const ext = path.extname(abs).toLowerCase();
		const failures: string[] = [];

		if (
			[".ts", ".tsx", ".js", ".jsx", ".svelte", ".json", ".jsonc"].includes(ext)
		) {
			const fmt = await runCmd("biome", ["format", "--write", abs], ctx.signal);
			if (!fmt.ok) failures.push(`Biome Format:\n${fmt.out}`);
			const res = await runCmd(
				"biome",
				["check", abs, "--max-diagnostics=4"],
				ctx.signal,
			);
			if (!res.ok) failures.push(`Biome:\n${res.out}`);
		} else if (ext === ".nix") {
			const fmt = await runCmd("alejandra", ["--quiet", abs], ctx.signal);
			if (!fmt.ok) failures.push(`Alejandra:\n${fmt.out}`);
			for (const [label, cmd, args] of [
				["Nix Syntax", "nix-instantiate", ["--parse", abs]],
				["Statix", "statix", ["check", abs]],
				["Deadnix", "deadnix", ["--fail", abs]],
			] as const) {
				const res = await runCmd(cmd, [...args], ctx.signal);
				if (!res.ok) {
					failures.push(`${label}:\n${res.out}`);
					break;
				}
			}
		} else if (ext === ".py") {
			const fmt = await runCmd("ruff", ["format", abs], ctx.signal);
			if (!fmt.ok) failures.push(`Ruff Format:\n${fmt.out}`);
			const res = await runCmd(
				"ruff",
				["check", "--output-format=concise", abs],
				ctx.signal,
			);
			if (!res.ok) failures.push(`Ruff:\n${res.out}`);
		} else if (ext === ".lua" || ext === ".luau") {
			const fmt = await runCmd("stylua", [abs], ctx.signal);
			if (!fmt.ok) failures.push(`StyLua:\n${fmt.out}`);
			if (hasAncestorFile(path.dirname(abs), "selene.toml")) {
				const res = await runCmd("selene", [abs], ctx.signal);
				if (!res.ok) failures.push(`Selene:\n${res.out}`);
			} else if (ext === ".lua") {
				const res = await runCmd("luac", ["-p", abs], ctx.signal);
				if (!res.ok) failures.push(`Lua Syntax:\n${res.out}`);
			}
		} else if (ext === ".sh" || ext === ".bash") {
			const fmt = await runCmd("shfmt", ["-w", abs], ctx.signal);
			if (!fmt.ok) failures.push(`shfmt:\n${fmt.out}`);
			const res = await runCmd("shellcheck", ["-f", "gcc", abs], ctx.signal);
			if (!res.ok) failures.push(`ShellCheck:\n${res.out}`);
		}

		if (failures.length > 0) {
			return {
				content: [
					...event.content,
					{
						type: "text",
						text: `\nPostHook VERIFICATION FAILED in ${abs}:\n${failures.join("\n\n")}`,
					},
				],
				isError: true,
			};
		}
		return undefined;
	});
}
