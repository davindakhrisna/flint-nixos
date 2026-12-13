import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXT_TO_LSP = {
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
	".mjs": {
		id: "ts",
		cmd: "typescript-language-server",
		args: ["--stdio"],
		languageId: "javascript",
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

const SEVERITY_LABELS = { 1: "error", 2: "warn", 3: "info", 4: "hint" };

class LspClient {
	constructor(spec, rootDir, onExit) {
		this.spec = spec;
		this.rootDir = rootDir;
		this.onExit = onExit;
		this.buf = Buffer.alloc(0);
		this.nextId = 1;
		this.pending = new Map();
		this.initPromise = null;
		this.closed = false;
		this.versions = new Map();
		this.syncedContent = new Map();
		this.diagWaiters = new Map();
		this.diagnostics = new Map();

		this.proc = spawn(spec.cmd, spec.args, {
			cwd: rootDir,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout.on("data", (chunk) => this.onData(chunk));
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

	failAll(err) {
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

	onData(chunk) {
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
				const msg = JSON.parse(body);
				if (
					msg.id !== undefined &&
					msg.method === undefined &&
					typeof msg.id === "number" &&
					this.pending.has(msg.id)
				) {
					const p = this.pending.get(msg.id);
					this.pending.delete(msg.id);
					if (msg.error) p.reject(new Error(msg.error.message ?? "LSP error"));
					else p.resolve(msg.result);
				} else if (msg.id !== undefined && msg.method !== undefined) {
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
				// Ignore malformed frame
			}
		}
	}

	send(obj) {
		if (this.closed || !this.proc.stdin.writable) {
			throw new Error(`LSP ${this.spec.cmd} is not running`);
		}
		const json = JSON.stringify(obj);
		const frame = `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
		this.proc.stdin.write(frame);
	}

	request(method, params, timeoutMs = 15000) {
		if (this.closed) {
			return Promise.reject(new Error(`LSP ${this.spec.cmd} is closed`));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pending.delete(id)) {
					reject(
						new Error(
							`LSP ${this.spec.cmd} ${method} timed out (${timeoutMs}ms)`,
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

	ensureInit() {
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

	async syncFile(filePath, languageId) {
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
				params: { textDocument: { uri, languageId, version: 1, text } },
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

	async query(action, filePath, languageId, line = 1, character = 1) {
		const { uri, changed } = await this.syncFile(filePath, languageId);
		if (action === "diagnostics") {
			if (changed || !this.diagnostics.has(uri)) {
				await new Promise((resolve) => {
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
			return (this.diagnostics.get(uri) ?? []).map((d) => ({
				line: d.range.start.line + 1,
				col: d.range.start.character + 1,
				severity: SEVERITY_LABELS[d.severity ?? 2] ?? "warn",
				message: d.message,
			}));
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
		const method =
			action === "definition"
				? "textDocument/definition"
				: "textDocument/references";
		const params =
			action === "references"
				? {
						textDocument: { uri },
						position: pos,
						context: { includeDeclaration: true },
					}
				: { textDocument: { uri }, position: pos };
		const res = await this.request(method, params);
		const locs = Array.isArray(res) ? res : res ? [res] : [];
		return locs.map((l) => {
			const locUri = l.uri ?? l.targetUri ?? "";
			const r = l.range ?? l.targetSelectionRange;
			return {
				file: locUri.startsWith("file://") ? fileURLToPath(locUri) : locUri,
				line: (r?.start?.line ?? 0) + 1,
				col: (r?.start?.character ?? 0) + 1,
			};
		});
	}

	close() {
		this.failAll(new Error(`LSP ${this.spec.cmd} shut down`));
		this.proc.kill();
	}
}

export class LspManager {
	constructor() {
		this.clients = new Map();
	}

	async query(cwd, action, rawPath, line = 1, character = 1) {
		const abs = path.resolve(cwd, rawPath);
		if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
			throw new Error(`File not found: ${abs}`);
		}
		const spec = EXT_TO_LSP[path.extname(abs).toLowerCase()];
		if (!spec) {
			throw new Error(`No LSP configured for ${path.extname(abs)}`);
		}
		const key = `${spec.id}:${path.resolve(cwd)}`;
		let client = this.clients.get(key);
		if (!client) {
			client = new LspClient(spec, path.resolve(cwd), () =>
				this.clients.delete(key),
			);
			this.clients.set(key, client);
		}
		return client.query(action, abs, spec.languageId, line, character);
	}

	closeAll() {
		for (const c of this.clients.values()) c.close();
		this.clients.clear();
	}
}
