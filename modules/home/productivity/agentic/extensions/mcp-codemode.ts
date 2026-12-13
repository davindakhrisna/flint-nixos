import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface McpServerConfig {
	command: string;
	args?: string[];
	env?: Record<string, string>;
}

interface PendingReq {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
}

const IGNORED_PROXY_KEYS = new Set([
	"then",
	"catch",
	"finally",
	"toJSON",
	"inspect",
	"constructor",
	"prototype",
	"valueOf",
	"toString",
]);

function safeStringify(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "undefined";
	try {
		return JSON.stringify(
			value,
			(_k, v) => (typeof v === "bigint" ? v.toString() : v),
			2,
		);
	} catch {
		return String(value);
	}
}

class StdioMcpClient {
	private proc: ChildProcessWithoutNullStreams;
	private buffer = "";
	private nextId = 1;
	private pending = new Map<number, PendingReq>();
	private initPromise: Promise<void> | null = null;
	private closed = false;

	constructor(
		private readonly name: string,
		cfg: McpServerConfig,
		private readonly onExit: () => void,
	) {
		this.proc = spawn(cfg.command, cfg.args ?? [], {
			env: { ...process.env, ...(cfg.env ?? {}) },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout.on("data", (chunk: Buffer) =>
			this.onData(chunk.toString("utf8")),
		);
		this.proc.stderr.resume();
		this.proc.on("error", (err) => {
			this.failAll(
				new Error(`MCP server "${this.name}" failed to start: ${err.message}`),
			);
		});
		this.proc.stdin.on("error", (err) => {
			this.failAll(
				new Error(`MCP server "${this.name}" stdin error: ${err.message}`),
			);
		});
		this.proc.on("exit", (code, signal) => {
			this.failAll(
				new Error(
					`MCP server "${this.name}" exited (${code ?? signal ?? "unknown"})`,
				),
			);
		});
	}

	private failAll(err: Error) {
		if (this.closed) return;
		this.closed = true;
		this.initPromise = null;
		this.onExit();
		for (const req of this.pending.values()) {
			req.reject(err);
		}
		this.pending.clear();
	}

	private onData(chunk: string) {
		this.buffer += chunk;
		while (true) {
			const nl = this.buffer.indexOf("\n");
			if (nl === -1) break;
			const line = this.buffer.slice(0, nl).trim();
			this.buffer = this.buffer.slice(nl + 1);
			if (!line) continue;
			try {
				const msg = JSON.parse(line) as {
					id?: number;
					result?: unknown;
					error?: { message?: string };
				};
				if (msg.id !== undefined && this.pending.has(msg.id)) {
					const p = this.pending.get(msg.id);
					this.pending.delete(msg.id);
					if (!p) continue;
					if (msg.error) {
						p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
					} else {
						p.resolve(msg.result);
					}
				}
			} catch {
				// Ignore non-JSON log lines
			}
		}
	}

	private writeMessage(payload: Record<string, unknown>) {
		if (this.closed || !this.proc.stdin.writable) {
			throw new Error(`MCP server "${this.name}" is not running`);
		}
		this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private request(
		method: string,
		params?: unknown,
		timeoutMs = 30000,
	): Promise<unknown> {
		if (this.closed) {
			return Promise.reject(new Error(`MCP server "${this.name}" is closed`));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pending.delete(id)) {
					reject(
						new Error(
							`MCP "${this.name}" request ${method} timed out after ${timeoutMs}ms`,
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
				this.writeMessage({ jsonrpc: "2.0", id, method, params });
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
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "pi-mcp-codemode", version: "1.0.0" },
				});
				this.writeMessage({
					jsonrpc: "2.0",
					method: "notifications/initialized",
				});
			})().catch((err) => {
				this.initPromise = null;
				throw err;
			});
		}
		return this.initPromise;
	}

	async listTools(): Promise<
		Array<{
			name: string;
			description?: string;
			inputSchema?: {
				properties?: Record<string, { type?: string }>;
				required?: string[];
			};
		}>
	> {
		await this.ensureInit();
		const res = (await this.request("tools/list", {})) as {
			tools?: Array<{
				name: string;
				description?: string;
				inputSchema?: {
					properties?: Record<string, { type?: string }>;
					required?: string[];
				};
			}>;
		};
		return res.tools ?? [];
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
	): Promise<unknown> {
		await this.ensureInit();
		const res = (await this.request("tools/call", {
			name,
			arguments: args,
		})) as {
			content?: Array<{ type: string; text?: string }>;
			isError?: boolean;
		};
		if (res.isError) {
			const msg =
				res.content?.map((c) => c.text ?? "").join("\n") || "MCP tool error";
			throw new Error(msg);
		}
		const text =
			res.content?.map((c) => c.text ?? JSON.stringify(c)).join("\n") ?? "";
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}

	close() {
		this.failAll(new Error(`MCP server "${this.name}" shut down`));
		this.proc.kill();
	}
}

function loadMcpConfigs(): Record<string, McpServerConfig> {
	const home = os.homedir();
	// Pi's mcp.json is loaded last so it takes precedence over any legacy Gemini config
	const candidates = [
		path.join(home, ".gemini", "config", "mcp_config.json"),
		path.join(home, ".pi", "agent", "mcp.json"),
	];
	const merged: Record<string, McpServerConfig> = {};
	for (const file of candidates) {
		if (!fs.existsSync(file)) continue;
		try {
			const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
				mcpServers?: Record<string, McpServerConfig>;
			};
			Object.assign(merged, parsed.mcpServers ?? {});
		} catch {
			// Skip malformed config
		}
	}
	return merged;
}

export default function mcpCodemodeExtension(pi: ExtensionAPI) {
	const clients = new Map<string, StdioMcpClient>();

	function getClient(server: string): StdioMcpClient {
		const existing = clients.get(server);
		if (existing) return existing;
		const configs = loadMcpConfigs();
		const cfg = configs[server];
		if (!cfg) {
			const avail = Object.keys(configs).join(", ") || "(none)";
			throw new Error(`Unknown MCP server "${server}". Available: ${avail}`);
		}
		const client = new StdioMcpClient(server, cfg, () =>
			clients.delete(server),
		);
		clients.set(server, client);
		return client;
	}

	pi.on("session_shutdown", () => {
		for (const c of clients.values()) c.close();
		clients.clear();
	});

	pi.registerTool(
		defineTool({
			name: "mcp_discover",
			label: "MCP Discover",
			description:
				"List configured MCP servers or compact tool signatures for a server without loading full JSON schemas.",
			parameters: Type.Object({
				server: Type.Optional(
					Type.String({
						description:
							"Server name to inspect. Omit to list all configured servers.",
					}),
				),
			}),
			async execute(_id, params) {
				const configs = loadMcpConfigs();
				if (!params.server) {
					const names = Object.keys(configs);
					return {
						content: [
							{
								type: "text",
								text: names.length
									? `Configured MCP servers: ${names.join(", ")}`
									: "No MCP servers configured in ~/.pi/agent/mcp.json",
							},
						],
						details: { servers: names },
					};
				}
				const tools = await getClient(params.server).listTools();
				const lines = tools.map((t) => {
					const props = Object.keys(t.inputSchema?.properties ?? {});
					const req = new Set(t.inputSchema?.required ?? []);
					const sig = props.map((p) => (req.has(p) ? p : `${p}?`)).join(", ");
					const desc = (t.description ?? "").split("\n")[0].slice(0, 100);
					return `- ${t.name}({ ${sig} }): ${desc}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Tools on "${params.server}":\n${lines.join("\n")}`,
						},
					],
					details: { server: params.server, count: tools.length },
				};
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "mcp_exec",
			label: "MCP Codemode Exec",
			description:
				"Execute an async JavaScript snippet with `mcp.<server>.<tool>(args)` proxy bindings. Filter/aggregate results in JS and `return` only the compact summary.",
			parameters: Type.Object({
				code: Type.String({
					description:
						"Async JS function body, e.g. `const res = await mcp['codebase-memory'].search_graph({ query: 'foo' }); return res;`",
				}),
				timeoutMs: Type.Optional(
					Type.Number({
						description: "Execution timeout in ms (default 30000)",
					}),
				),
			}),
			async execute(_id, params) {
				const mcpProxy = new Proxy(
					{},
					{
						get(_t, serverKey) {
							if (
								typeof serverKey !== "string" ||
								IGNORED_PROXY_KEYS.has(serverKey)
							) {
								return undefined;
							}
							return new Proxy(
								{},
								{
									get(_t2, toolKey) {
										if (
											typeof toolKey !== "string" ||
											IGNORED_PROXY_KEYS.has(toolKey)
										) {
											return undefined;
										}
										return (args: Record<string, unknown> = {}) =>
											getClient(serverKey).callTool(toolKey, args);
									},
								},
							);
						},
					},
				);

				const logs: string[] = [];
				const sandboxTimers = new Set<ReturnType<typeof setTimeout>>();
				const trackedSetTimeout = (
					fn: (...args: unknown[]) => void,
					ms?: number,
					...args: unknown[]
				) => {
					const handle = setTimeout(() => {
						sandboxTimers.delete(handle);
						fn(...args);
					}, ms);
					sandboxTimers.add(handle);
					return handle;
				};
				const trackedClearTimeout = (handle: ReturnType<typeof setTimeout>) => {
					sandboxTimers.delete(handle);
					clearTimeout(handle);
				};

				const sandbox = {
					mcp: mcpProxy,
					setTimeout: trackedSetTimeout,
					clearTimeout: trackedClearTimeout,
					URL,
					TextEncoder,
					TextDecoder,
					console: {
						log: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
						error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
					},
				};
				const ctx = vm.createContext(sandbox);
				const wrapped = `(async () => {\n${params.code}\n})()`;
				const timeout = Math.min(
					Math.max(params.timeoutMs ?? 30000, 1000),
					120000,
				);

				let execTimer: ReturnType<typeof setTimeout> | undefined;
				let result: unknown;
				try {
					result = await Promise.race([
						vm.runInContext(wrapped, ctx, { timeout }) as Promise<unknown>,
						new Promise((_, reject) => {
							execTimer = setTimeout(
								() =>
									reject(new Error(`mcp_exec timed out after ${timeout}ms`)),
								timeout,
							);
						}),
					]);
				} finally {
					if (execTimer) clearTimeout(execTimer);
					for (const handle of sandboxTimers) clearTimeout(handle);
					sandboxTimers.clear();
				}

				const out = safeStringify(result);
				const text = logs.length ? `${logs.join("\n")}\n---\n${out}` : out;
				const clipped =
					text.length > 24000
						? `${text.slice(0, 24000)}\n[Truncated at 24000 chars]`
						: text;
				return {
					content: [{ type: "text", text: clipped }],
					details: { ok: true },
				};
			},
		}),
	);
}
