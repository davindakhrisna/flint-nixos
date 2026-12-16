#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import * as vm from "node:vm";
import { queryBlastRadius } from "./blast-radius.mjs";
import { LspManager } from "./lsp.mjs";
import { shapeOutput } from "./output-shaper.mjs";
import { loadConfig, logTrace, PATHS } from "./state.mjs";
import { listTools, pruneTools, runTool, saveTool } from "./tools.mjs";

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

function safeStringify(value) {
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

class BackendMcpClient {
	constructor(name, cfg, onExit, baseCwd) {
		this.name = name;
		this.onExit = onExit;
		this.buffer = "";
		this.nextId = 1;
		this.pending = new Map();
		this.initPromise = null;
		this.closed = false;

		const spawnCwd = cfg.cwd ? path.resolve(baseCwd, String(cfg.cwd)) : baseCwd;
		this.proc = spawn(cfg.command, cfg.args ?? [], {
			env: { ...process.env, ...(cfg.env ?? {}) },
			cwd: spawnCwd,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc.stdout.on("data", (chunk) => this.onData(chunk.toString("utf8")));
		this.proc.stderr.resume();
		this.proc.on("error", (err) => {
			this.failAll(
				new Error(`Backend MCP "${this.name}" failed to start: ${err.message}`),
			);
		});
		this.proc.stdin.on("error", (err) => {
			this.failAll(
				new Error(`Backend MCP "${this.name}" stdin error: ${err.message}`),
			);
		});
		this.proc.on("exit", (code, signal) => {
			this.failAll(
				new Error(
					`Backend MCP "${this.name}" exited (${code ?? signal ?? "unknown"})`,
				),
			);
		});
	}

	failAll(err) {
		if (this.closed) return;
		this.closed = true;
		this.initPromise = null;
		this.onExit();
		for (const req of this.pending.values()) req.reject(err);
		this.pending.clear();
	}

	onData(chunk) {
		this.buffer += chunk;
		while (true) {
			const nl = this.buffer.indexOf("\n");
			if (nl === -1) break;
			const line = this.buffer.slice(0, nl).trim();
			this.buffer = this.buffer.slice(nl + 1);
			if (!line) continue;
			try {
				const msg = JSON.parse(line);
				if (msg.id !== undefined && this.pending.has(msg.id)) {
					const p = this.pending.get(msg.id);
					this.pending.delete(msg.id);
					if (msg.error) {
						p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
					} else {
						p.resolve(msg.result);
					}
				}
			} catch {
				// Ignore non-JSON stderr/stdout noise
			}
		}
	}

	writeMessage(payload) {
		if (this.closed || !this.proc.stdin.writable) {
			throw new Error(`Backend MCP "${this.name}" is not running`);
		}
		this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	request(method, params, timeoutMs = 30000) {
		if (this.closed) {
			return Promise.reject(new Error(`Backend MCP "${this.name}" is closed`));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pending.delete(id)) {
					reject(
						new Error(
							`Backend MCP "${this.name}" ${method} timed out (${timeoutMs}ms)`,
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

	async ensureInit() {
		if (!this.initPromise) {
			this.initPromise = (async () => {
				await this.request("initialize", {
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "flint-mcp-codemode", version: "1.0.0" },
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

	async listTools() {
		await this.ensureInit();
		const res = await this.request("tools/list", {});
		return res?.tools ?? [];
	}

	async callTool(name, args) {
		await this.ensureInit();
		const res = await this.request("tools/call", { name, arguments: args });
		if (res?.isError) {
			const msg =
				res.content?.map((c) => c.text ?? "").join("\n") || "MCP tool error";
			throw new Error(msg);
		}
		const text =
			res?.content?.map((c) => c.text ?? JSON.stringify(c)).join("\n") ?? "";
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}

	close() {
		this.failAll(new Error(`Backend MCP "${this.name}" shut down`));
		this.proc.kill();
	}
}

function parseSseMessages(text) {
	const messages = [];
	for (const event of text.replace(/\r\n/g, "\n").split("\n\n")) {
		const data = event
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n")
			.trim();
		if (!data) continue;
		try {
			messages.push(JSON.parse(data));
		} catch {
			// Ignore non-JSON SSE noise
		}
	}
	return messages;
}

class BackendHttpMcpClient {
	constructor(name, cfg, onExit) {
		this.name = name;
		this.onExit = onExit;
		this.headers =
			cfg.headers && typeof cfg.headers === "object" ? cfg.headers : {};
		this.url = String(cfg.url ?? "");
		if (!/^https?:\/\//i.test(this.url)) {
			throw new Error(`Backend MCP "${name}" has invalid url`);
		}
		this.nextId = 1;
		this.sessionId = "";
		this.initPromise = null;
		this.closed = false;
	}

	async post(payload, timeoutMs = 30000) {
		if (this.closed) {
			throw new Error(`Backend MCP "${this.name}" is closed`);
		}
		const headers = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...this.headers,
		};
		if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
		const res = await fetch(this.url, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(timeoutMs),
		});
		const sid = res.headers.get("mcp-session-id");
		if (sid) this.sessionId = sid;
		const text = await res.text();
		if (!res.ok) {
			throw new Error(
				`Backend MCP "${this.name}" HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
			);
		}
		if (!text.trim()) return [];
		const contentType = res.headers.get("content-type") ?? "";
		if (contentType.includes("text/event-stream")) {
			return parseSseMessages(text);
		}
		try {
			const parsed = JSON.parse(text);
			return Array.isArray(parsed) ? parsed : [parsed];
		} catch {
			return parseSseMessages(text);
		}
	}

	async request(method, params, timeoutMs = 30000) {
		const id = this.nextId++;
		const messages = await this.post(
			{ jsonrpc: "2.0", id, method, params },
			timeoutMs,
		);
		const msg = messages.find((m) => m && m.id === id);
		if (!msg) {
			throw new Error(
				`Backend MCP "${this.name}" returned no response for ${method}`,
			);
		}
		if (msg.error) {
			throw new Error(msg.error.message ?? JSON.stringify(msg.error));
		}
		return msg.result;
	}

	async ensureInit() {
		if (!this.initPromise) {
			this.initPromise = (async () => {
				await this.request("initialize", {
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "flint-mcp-codemode", version: "1.0.0" },
				});
				await this.post({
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

	async listTools() {
		await this.ensureInit();
		const res = await this.request("tools/list", {});
		return res?.tools ?? [];
	}

	async callTool(name, args) {
		await this.ensureInit();
		const res = await this.request("tools/call", { name, arguments: args });
		if (res?.isError) {
			const msg =
				res.content?.map((c) => c.text ?? "").join("\n") || "MCP tool error";
			throw new Error(msg);
		}
		const text =
			res?.content?.map((c) => c.text ?? JSON.stringify(c)).join("\n") ?? "";
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		if (this.onExit) this.onExit();
		if (this.sessionId) {
			const headers = { "mcp-session-id": this.sessionId, ...this.headers };
			fetch(this.url, {
				method: "DELETE",
				headers,
				signal: AbortSignal.timeout(2000),
			}).catch(() => {});
		}
	}
}

const DEFAULT_BACKEND_CONFIGS = {
	tokensave: { command: "tokensave", args: ["serve"] },
};

function parseBackendServers(raw) {
	if (!raw || typeof raw !== "object") return {};
	const container =
		raw.mcpServers && typeof raw.mcpServers === "object" ? raw.mcpServers : raw;
	const out = {};
	for (const [name, cfg] of Object.entries(container)) {
		if (IGNORED_PROXY_KEYS.has(name) || !cfg || typeof cfg !== "object") {
			continue;
		}
		if (typeof cfg.command === "string" || typeof cfg.url === "string") {
			out[name] = cfg;
		}
	}
	return out;
}

function readBackendConfigFile(file) {
	try {
		if (!fs.existsSync(file)) return {};
		return parseBackendServers(JSON.parse(fs.readFileSync(file, "utf8")));
	} catch {
		return {};
	}
}

function loadGlobalBackendConfigs() {
	try {
		if (fs.existsSync(PATHS.mcpServersFile)) {
			const parsed = JSON.parse(fs.readFileSync(PATHS.mcpServersFile, "utf8"));
			if (parsed && typeof parsed === "object") {
				return parseBackendServers(parsed);
			}
		}
	} catch {
		// Fall back to default tokensave entry
	}
	return { ...DEFAULT_BACKEND_CONFIGS };
}

function parseEnvBackendConfigs(cwd) {
	const raw = process.env.FLINT_HARNESS_MCP_SERVERS?.trim();
	if (!raw) return {};
	try {
		if (raw.startsWith("{")) {
			return parseBackendServers(JSON.parse(raw));
		}
		return readBackendConfigFile(path.resolve(cwd || process.cwd(), raw));
	} catch {
		return {};
	}
}

function loadBackendConfigs(cwd) {
	let configs = loadGlobalBackendConfigs();
	const dirs = [];
	let dir = path.resolve(cwd || process.cwd());
	while (true) {
		dirs.push(dir);
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	for (const ancestor of dirs.reverse()) {
		configs = {
			...configs,
			...readBackendConfigFile(path.join(ancestor, ".mcp.json")),
		};
		configs = {
			...configs,
			...readBackendConfigFile(
				path.join(ancestor, ".flint-harness", "mcp-servers.json"),
			),
		};
	}
	return { ...configs, ...parseEnvBackendConfigs(cwd) };
}

function isHttpBackendConfig(cfg) {
	const type = String(cfg.type ?? "").toLowerCase();
	if (type === "http" || type === "streamable-http" || type === "remote") {
		return true;
	}
	return !cfg.command && typeof cfg.url === "string";
}

const clients = new Map();
const lspManager = new LspManager();
function getClient(server, cwd) {
	const effectiveCwd = path.resolve(cwd || process.cwd());
	const cacheKey = `${server}::${effectiveCwd}`;
	const existing = clients.get(cacheKey);
	if (existing) return existing;
	const configs = loadBackendConfigs(effectiveCwd);
	const cfg = configs[server];
	if (!cfg) {
		const avail = Object.keys(configs).join(", ") || "(none)";
		throw new Error(
			`Unknown backend MCP "${server}". Configured in ${PATHS.mcpServersFile}, project .mcp.json/.flint-harness/mcp-servers.json, or FLINT_HARNESS_MCP_SERVERS: ${avail}`,
		);
	}
	const onExit = () => clients.delete(cacheKey);
	const client = isHttpBackendConfig(cfg)
		? new BackendHttpMcpClient(server, cfg, onExit)
		: new BackendMcpClient(server, cfg, onExit, effectiveCwd);
	clients.set(cacheKey, client);
	return client;
}

const PROXY_TOOLS = [
	{
		name: "mcp_discover",
		description:
			"List backend MCP servers or ultra-compact 1-line tool signatures (filtered by optional query) without loading JSON schemas.",
		inputSchema: {
			type: "object",
			properties: {
				server: {
					type: "string",
					description:
						"Backend server name (e.g. tokensave). Omit to list servers.",
				},
				query: {
					type: "string",
					description: "Optional substring filter on tool name/description.",
				},
				cwd: {
					type: "string",
					description:
						"Optional working directory for project-local MCP discovery.",
				},
			},
		},
	},
	{
		name: "mcp_exec",
		description:
			"Run an async JS snippet with `mcp.<server>.<tool>(args)` and `harness.{lsp,blastRadius,tools}` proxies. Filter/project in JS and return only compact results.",
		inputSchema: {
			type: "object",
			required: ["code"],
			properties: {
				code: {
					type: "string",
					description:
						"Async JS body, e.g. `const r = await mcp.tokensave.search({ query: 'auth' }); return r.slice(0, 5);`",
				},
				cwd: {
					type: "string",
					description: "Optional working directory for harness helpers.",
				},
				timeoutMs: {
					type: "number",
					description: "Timeout in ms (default 30000, max 120000).",
				},
			},
		},
	},
];

async function handleDiscover(args) {
	const cwd = String(args?.cwd ?? process.cwd());
	const configs = loadBackendConfigs(cwd);
	if (!args?.server) {
		const names = Object.keys(configs);
		return names.length
			? `Servers: ${names.join(", ")}\nBuilt-in in mcp_exec: harness.lsp.{diagnostics,definition,references,hover}, harness.blastRadius(file), harness.tools.{list,save,run,prune}`
			: `No backend MCP servers configured in ${PATHS.mcpServersFile} or project config`;
	}
	const tools = await getClient(args.server, cwd).listTools();
	const q = String(args.query ?? "").toLowerCase();
	const filtered = q
		? tools.filter(
				(t) =>
					t.name.toLowerCase().includes(q) ||
					String(t.description ?? "")
						.toLowerCase()
						.includes(q),
			)
		: tools;

	const lines = filtered.map((t) => {
		const props = t.inputSchema?.properties ?? {};
		const req = new Set(t.inputSchema?.required ?? []);
		const sig = Object.entries(props)
			.map(([k, v]) => `${k}${req.has(k) ? "" : "?"}:${v?.type ?? "any"}`)
			.join(",");
		const desc = String(t.description ?? "")
			.split("\n")[0]
			.slice(0, 72);
		return `${t.name}(${sig}) - ${desc}`;
	});

	const header = `${args.server}: ${filtered.length}/${tools.length} tools${q ? ` (filter: "${q}")` : ""}`;
	return shapeOutput(`${header}\n${lines.join("\n")}`, {
		maxLines: 80,
		maxChars: 5000,
	}).text;
}

async function handleExec(args) {
	const code = String(args?.code ?? "");
	const cwd = String(args?.cwd ?? process.cwd());
	const cfg = loadConfig();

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
							return (toolArgs = {}) =>
								getClient(serverKey, cwd).callTool(toolKey, toolArgs);
						},
					},
				);
			},
		},
	);

	const harnessHelpers = {
		lsp: {
			diagnostics: (file) => lspManager.query(cwd, "diagnostics", file),
			definition: (file, line, col) =>
				lspManager.query(cwd, "definition", file, line, col),
			references: (file, line, col) =>
				lspManager.query(cwd, "references", file, line, col),
			hover: (file, line, col) =>
				lspManager.query(cwd, "hover", file, line, col),
		},
		blastRadius: (file, minCoupling = cfg.blastRadiusThreshold) =>
			queryBlastRadius(cwd, file, { minCoupling }),
		tools: {
			list: () => listTools(cwd),
			save: (name, src, desc, runtime) =>
				saveTool(cwd, name, src, desc, runtime),
			run: (name, toolArgs) => runTool(cwd, name, toolArgs),
			prune: () => pruneTools(cwd),
		},
	};

	const logs = [];
	const sandboxTimers = new Set();
	const trackedSetTimeout = (fn, ms, ...rest) => {
		const h = setTimeout(() => {
			sandboxTimers.delete(h);
			fn(...rest);
		}, ms);
		sandboxTimers.add(h);
		return h;
	};
	const trackedClearTimeout = (h) => {
		sandboxTimers.delete(h);
		clearTimeout(h);
	};

	const sandbox = {
		mcp: mcpProxy,
		harness: harnessHelpers,
		setTimeout: trackedSetTimeout,
		clearTimeout: trackedClearTimeout,
		URL,
		TextEncoder,
		TextDecoder,
		console: {
			log: (...a) => logs.push(a.map(String).join(" ")),
			error: (...a) => logs.push(a.map(String).join(" ")),
		},
	};
	const ctx = vm.createContext(sandbox);
	const wrapped = `(async () => {\n${code}\n})()`;
	const timeout = Math.min(
		Math.max(Number(args?.timeoutMs) || 30000, 1000),
		120000,
	);

	let execTimer;
	let result;
	try {
		result = await Promise.race([
			vm.runInContext(wrapped, ctx, { timeout }),
			new Promise((_, reject) => {
				execTimer = setTimeout(
					() => reject(new Error(`mcp_exec timed out after ${timeout}ms`)),
					timeout,
				);
			}),
		]);
	} finally {
		if (execTimer) clearTimeout(execTimer);
		for (const h of sandboxTimers) clearTimeout(h);
		sandboxTimers.clear();
	}

	const rawOut = safeStringify(result);
	const combined = logs.length ? `${logs.join("\n")}\n---\n${rawOut}` : rawOut;
	const shaped = shapeOutput(combined, {
		cwd,
		maxLines: cfg.outputMaxLines,
		maxChars: cfg.outputMaxChars,
	});
	logTrace({
		phase: "codemode",
		rawBytes: shaped.rawBytes,
		shapedBytes: shaped.shapedBytes,
		truncated: shaped.truncated,
	});
	return shaped.text;
}

function writeReply(id, result, error) {
	const payload = error
		? { jsonrpc: "2.0", id, error }
		: { jsonrpc: "2.0", id, result };
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function handleRpc(msg) {
	if (msg.method === "initialize") {
		writeReply(msg.id, {
			protocolVersion: "2024-11-05",
			capabilities: { tools: {} },
			serverInfo: { name: "flint-mcp-codemode", version: "1.0.0" },
		});
		return;
	}
	if (msg.method === "notifications/initialized" || msg.id === undefined) {
		return;
	}
	if (msg.method === "tools/list") {
		writeReply(msg.id, { tools: PROXY_TOOLS });
		return;
	}
	if (msg.method === "tools/call") {
		const name = msg.params?.name;
		const args = msg.params?.arguments ?? {};
		try {
			let text;
			if (name === "mcp_discover") text = await handleDiscover(args);
			else if (name === "mcp_exec") text = await handleExec(args);
			else throw new Error(`Unknown tool: ${name}`);
			writeReply(msg.id, { content: [{ type: "text", text }] });
		} catch (err) {
			writeReply(msg.id, {
				isError: true,
				content: [
					{
						type: "text",
						text: err instanceof Error ? err.message : String(err),
					},
				],
			});
		}
		return;
	}
	writeReply(msg.id, undefined, {
		code: -32601,
		message: `Method not found: ${msg.method}`,
	});
}

function cleanup() {
	for (const c of clients.values()) c.close();
	clients.clear();
	lspManager.closeAll();
}

process.on("SIGINT", () => {
	cleanup();
	process.exit(0);
});
process.on("SIGTERM", () => {
	cleanup();
	process.exit(0);
});

const rl = readline.createInterface({
	input: process.stdin,
	crlfDelay: Number.POSITIVE_INFINITY,
});
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	try {
		const msg = JSON.parse(trimmed);
		handleRpc(msg).catch((err) => {
			if (msg.id !== undefined) {
				writeReply(msg.id, undefined, {
					code: -32603,
					message: err instanceof Error ? err.message : String(err),
				});
			}
		});
	} catch {
		// Ignore invalid JSON line
	}
});
rl.on("close", cleanup);
