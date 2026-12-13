import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface LspSpec {
	id: string;
	cmd: string;
	args: string[];
	languageId: string;
}

const EXT_TO_LSP: Record<string, LspSpec> = {
	".nix": { id: "nix", cmd: "nil", args: [], languageId: "nix" },
	".ts": {
		id: "ts",
		cmd: "typescript-language-server",
		args: ["--stdio"],
		languageId: "typescript",
	},
	".tsx": {
		id: "ts",
		cmd: "typescript-language-server",
		args: ["--stdio"],
		languageId: "typescriptreact",
	},
	".js": {
		id: "ts",
		cmd: "typescript-language-server",
		args: ["--stdio"],
		languageId: "javascript",
	},
	".jsx": {
		id: "ts",
		cmd: "typescript-language-server",
		args: ["--stdio"],
		languageId: "javascriptreact",
	},
	".py": {
		id: "py",
		cmd: "pyright-langserver",
		args: ["--stdio"],
		languageId: "python",
	},
	".rs": { id: "rs", cmd: "rust-analyzer", args: [], languageId: "rust" },
	".go": { id: "go", cmd: "gopls", args: [], languageId: "go" },
	".c": { id: "c", cmd: "clangd", args: [], languageId: "c" },
	".cpp": { id: "c", cmd: "clangd", args: [], languageId: "cpp" },
	".h": { id: "c", cmd: "clangd", args: [], languageId: "c" },
	".hpp": { id: "c", cmd: "clangd", args: [], languageId: "cpp" },
	".sh": {
		id: "sh",
		cmd: "bash-language-server",
		args: ["start"],
		languageId: "shellscript",
	},
	".bash": {
		id: "sh",
		cmd: "bash-language-server",
		args: ["start"],
		languageId: "shellscript",
	},
	".lua": {
		id: "lua",
		cmd: "lua-language-server",
		args: [],
		languageId: "lua",
	},
	".toml": {
		id: "toml",
		cmd: "taplo",
		args: ["lsp", "stdio"],
		languageId: "toml",
	},
	".yaml": {
		id: "yaml",
		cmd: "yaml-language-server",
		args: ["--stdio"],
		languageId: "yaml",
	},
	".yml": {
		id: "yaml",
		cmd: "yaml-language-server",
		args: ["--stdio"],
		languageId: "yaml",
	},
	".html": {
		id: "html",
		cmd: "vscode-html-language-server",
		args: ["--stdio"],
		languageId: "html",
	},
	".css": {
		id: "css",
		cmd: "vscode-css-language-server",
		args: ["--stdio"],
		languageId: "css",
	},
	".json": {
		id: "json",
		cmd: "vscode-json-language-server",
		args: ["--stdio"],
		languageId: "json",
	},
	".jsonc": {
		id: "json",
		cmd: "vscode-json-language-server",
		args: ["--stdio"],
		languageId: "jsonc",
	},
};

const SEVERITY_LABELS: Record<number, string> = {
	1: "error",
	2: "warn",
	3: "info",
	4: "hint",
};

interface LspDiagnostic {
	range: { start: { line: number; character: number } };
	severity?: number;
	message: string;
}

function isRegularFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

class LspClient {
	private proc: ChildProcessWithoutNullStreams;
	private buf = Buffer.alloc(0);
	private nextId = 1;
	private pending = new Map<
		number,
		{ resolve: (v: unknown) => void; reject: (e: Error) => void }
	>();
	private initPromise: Promise<void> | null = null;
	private closed = false;
	private versions = new Map<string, number>();
	private syncedContent = new Map<string, string>();
	private diagWaiters = new Map<string, Array<() => void>>();
	public diagnostics = new Map<string, LspDiagnostic[]>();

	constructor(
		private readonly spec: LspSpec,
		private readonly rootDir: string,
		private readonly onExit: () => void,
	) {
		this.proc = spawn(spec.cmd, spec.args, {
			cwd: rootDir,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
		this.proc.stderr.resume();
		this.proc.on("error", (err) => {
			this.failAll(
				new Error(`LSP ${spec.cmd} failed to start: ${err.message}`),
			);
		});
		this.proc.stdin.on("error", (err) => {
			this.failAll(new Error(`LSP ${spec.cmd} stdin error: ${err.message}`));
		});
		this.proc.on("exit", (code, signal) => {
			this.failAll(
				new Error(`LSP ${spec.cmd} exited (${code ?? signal ?? "unknown"})`),
			);
		});
	}

	private failAll(err: Error) {
		if (this.closed) return;
		this.closed = true;
		this.initPromise = null;
		this.onExit();
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
		for (const waiters of this.diagWaiters.values()) {
			for (const w of waiters) w();
		}
		this.diagWaiters.clear();
	}

	private onData(chunk: Buffer) {
		this.buf = Buffer.concat([this.buf, chunk]);
		while (true) {
			const headerEnd = this.buf.indexOf("\r\n\r\n");
			if (headerEnd === -1) break;
			const header = this.buf.subarray(0, headerEnd).toString("ascii");
			const lenMatch = header.match(/Content-Length:\s*(\d+)/i);
			if (!lenMatch) {
				this.buf = this.buf.subarray(headerEnd + 4);
				continue;
			}
			const len = Number(lenMatch[1]);
			const totalEnd = headerEnd + 4 + len;
			if (this.buf.length < totalEnd) break;
			const body = this.buf.subarray(headerEnd + 4, totalEnd).toString("utf8");
			this.buf = this.buf.subarray(totalEnd);
			try {
				const msg = JSON.parse(body) as {
					id?: number | string;
					method?: string;
					params?: {
						uri?: string;
						diagnostics?: LspDiagnostic[];
						items?: unknown[];
					};
					result?: unknown;
					error?: { message?: string };
				};
				if (
					msg.id !== undefined &&
					msg.method === undefined &&
					typeof msg.id === "number" &&
					this.pending.has(msg.id)
				) {
					const p = this.pending.get(msg.id);
					this.pending.delete(msg.id);
					if (!p) continue;
					if (msg.error) p.reject(new Error(msg.error.message ?? "LSP error"));
					else p.resolve(msg.result);
				} else if (msg.id !== undefined && msg.method !== undefined) {
					// Acknowledge server-initiated requests so strict LSPs never stall
					const result =
						msg.method === "workspace/configuration"
							? (msg.params?.items ?? []).map(() => ({}))
							: null;
					try {
						this.send({ jsonrpc: "2.0", id: msg.id, result });
					} catch {
						// Ignore if server closed before reply
					}
				} else if (
					msg.method === "textDocument/publishDiagnostics" &&
					msg.params?.uri
				) {
					this.diagnostics.set(msg.params.uri, msg.params.diagnostics ?? []);
					const waiters = this.diagWaiters.get(msg.params.uri);
					if (waiters) {
						this.diagWaiters.delete(msg.params.uri);
						for (const w of waiters) w();
					}
				}
			} catch {
				// Ignore malformed JSON-RPC frame
			}
		}
	}

	private send(obj: unknown) {
		if (this.closed || !this.proc.stdin.writable) {
			throw new Error(`LSP ${this.spec.cmd} is not running`);
		}
		const json = JSON.stringify(obj);
		const frame = `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
		this.proc.stdin.write(frame);
	}

	private request(
		method: string,
		params: unknown,
		timeoutMs = 15000,
	): Promise<unknown> {
		if (this.closed) {
			return Promise.reject(new Error(`LSP ${this.spec.cmd} is closed`));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pending.delete(id)) {
					reject(
						new Error(
							`LSP ${this.spec.cmd} ${method} timed out after ${timeoutMs}ms`,
						),
					);
				}
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			try {
				this.send({ jsonrpc: "2.0", id, method, params });
			} catch (err) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	async ensureInit(): Promise<void> {
		if (!this.initPromise) {
			this.initPromise = (async () => {
				await this.request("initialize", {
					processId: process.pid,
					rootUri: pathToFileURL(this.rootDir).href,
					capabilities: {
						textDocument: {
							publishDiagnostics: {},
							hover: { contentFormat: ["markdown", "plaintext"] },
						},
					},
				});
				this.send({ jsonrpc: "2.0", method: "initialized", params: {} });
			})().catch((err) => {
				this.initPromise = null;
				throw err;
			});
		}
		return this.initPromise;
	}

	async syncFile(
		filePath: string,
		languageId: string,
	): Promise<{ uri: string; changed: boolean }> {
		await this.ensureInit();
		const uri = pathToFileURL(filePath).href;
		const text = fs.readFileSync(filePath, "utf8");
		const prev = this.versions.get(uri);
		if (prev === undefined) {
			this.versions.set(uri, 1);
			this.syncedContent.set(uri, text);
			this.send({
				jsonrpc: "2.0",
				method: "textDocument/didOpen",
				params: {
					textDocument: {
						uri,
						languageId,
						version: 1,
						text,
					},
				},
			});
			return { uri, changed: true };
		}
		if (this.syncedContent.get(uri) === text) {
			return { uri, changed: false };
		}
		const next = prev + 1;
		this.versions.set(uri, next);
		this.syncedContent.set(uri, text);
		this.send({
			jsonrpc: "2.0",
			method: "textDocument/didChange",
			params: {
				textDocument: { uri, version: next },
				contentChanges: [{ text }],
			},
		});
		return { uri, changed: true };
	}

	async query(
		action: string,
		filePath: string,
		languageId: string,
		line?: number,
		character?: number,
	): Promise<unknown> {
		const { uri, changed } = await this.syncFile(filePath, languageId);
		if (action === "diagnostics") {
			if (changed || !this.diagnostics.has(uri)) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(
						resolve,
						this.diagnostics.has(uri) ? 250 : 1500,
					);
					const list = this.diagWaiters.get(uri) ?? [];
					list.push(() => {
						clearTimeout(timer);
						resolve();
					});
					this.diagWaiters.set(uri, list);
				});
			}
			return this.diagnostics.get(uri) ?? [];
		}
		const pos = {
			line: Math.max((line ?? 1) - 1, 0),
			character: Math.max((character ?? 1) - 1, 0),
		};
		if (action === "hover") {
			return this.request("textDocument/hover", {
				textDocument: { uri },
				position: pos,
			});
		}
		if (action === "definition") {
			return this.request("textDocument/definition", {
				textDocument: { uri },
				position: pos,
			});
		}
		if (action === "references") {
			return this.request("textDocument/references", {
				textDocument: { uri },
				position: pos,
				context: { includeDeclaration: true },
			});
		}
		return null;
	}

	close() {
		this.failAll(new Error(`LSP ${this.spec.cmd} shut down`));
		this.proc.kill();
	}
}

export default function lspExtension(pi: ExtensionAPI) {
	const clients = new Map<string, LspClient>();

	function getClient(
		filePath: string,
		cwd: string,
	): { client: LspClient; spec: LspSpec } | null {
		const spec = EXT_TO_LSP[path.extname(filePath).toLowerCase()];
		if (!spec) return null;
		const key = `${spec.id}:${cwd}`;
		let client = clients.get(key);
		if (!client) {
			client = new LspClient(spec, cwd, () => clients.delete(key));
			clients.set(key, client);
		}
		return { client, spec };
	}

	pi.on("session_shutdown", () => {
		for (const c of clients.values()) c.close();
		clients.clear();
	});

	pi.registerTool(
		defineTool({
			name: "lsp",
			label: "LSP Query",
			description:
				"Query Nix-provided language servers (nil, lua-language-server, clangd, bash-language-server, gopls, pyright, rust-analyzer, taplo, yaml-language-server, vscode-langservers-extracted, typescript-language-server) for diagnostics, definition, references, or hover.",
			parameters: Type.Object({
				action: StringEnum([
					"diagnostics",
					"definition",
					"references",
					"hover",
				] as const),
				path: Type.String({ description: "File path" }),
				line: Type.Optional(
					Type.Number({
						description:
							"1-based line number (for definition/references/hover)",
					}),
				),
				character: Type.Optional(
					Type.Number({ description: "1-based column number (default 1)" }),
				),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const abs = path.resolve(ctx.cwd, params.path);
				if (!isRegularFile(abs)) {
					throw new Error(`File not found or not a regular file: ${abs}`);
				}
				const resolved = getClient(abs, ctx.cwd);
				if (!resolved) {
					return {
						content: [
							{
								type: "text",
								text: `No LSP configured for ${path.extname(abs)}`,
							},
						],
						details: {},
					};
				}
				const result = await resolved.client.query(
					params.action,
					abs,
					resolved.spec.languageId,
					params.line,
					params.character,
				);
				if (params.action === "diagnostics") {
					const diags = result as LspDiagnostic[];
					if (!diags.length) {
						return {
							content: [{ type: "text", text: "No LSP diagnostics." }],
							details: { count: 0 },
						};
					}
					const text = diags
						.slice(0, 20)
						.map((d) => {
							const sev = SEVERITY_LABELS[d.severity ?? 2] ?? "warn";
							return `L${d.range.start.line + 1}:${d.range.start.character + 1} [${sev}] ${d.message}`;
						})
						.join("\n");
					return {
						content: [{ type: "text", text }],
						details: { count: diags.length },
					};
				}
				if (params.action === "definition" || params.action === "references") {
					const locs = (
						Array.isArray(result) ? result : result ? [result] : []
					) as Array<{
						uri?: string;
						targetUri?: string;
						range?: { start: { line: number; character: number } };
						targetSelectionRange?: {
							start: { line: number; character: number };
						};
					}>;
					if (!locs.length) {
						return {
							content: [{ type: "text", text: "No locations found." }],
							details: { count: 0 },
						};
					}
					const text = locs
						.slice(0, 30)
						.map((l) => {
							const uri = l.uri ?? l.targetUri ?? "";
							const r = l.range ?? l.targetSelectionRange;
							const fp = uri.startsWith("file://") ? fileURLToPath(uri) : uri;
							return `${fp}:${(r?.start.line ?? 0) + 1}:${(r?.start.character ?? 0) + 1}`;
						})
						.join("\n");
					return {
						content: [{ type: "text", text }],
						details: { count: locs.length },
					};
				}
				return {
					content: [
						{
							type: "text",
							text:
								typeof result === "string"
									? result
									: JSON.stringify(result, null, 2),
						},
					],
					details: {},
				};
			},
		}),
	);
}
