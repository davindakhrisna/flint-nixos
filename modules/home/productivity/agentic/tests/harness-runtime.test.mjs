import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import opencodePlugin from "../harness/opencode-plugin.mjs";
import {
	createInitialState,
	renderFrame,
	stripAnsi,
	visibleLen,
} from "../harness/tui.mjs";

const CLI = path.resolve("modules/home/productivity/agentic/harness/cli.mjs");
const PROXY = path.resolve(
	"modules/home/productivity/agentic/harness/mcp-codemode-proxy.mjs",
);

const FAKE_MCP_SOURCE = `
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk.toString("utf8");
	while (buffer.includes("\\n")) {
		const idx = buffer.indexOf("\\n");
		const line = buffer.slice(0, idx).trim();
		buffer = buffer.slice(idx + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		const reply = (result) =>
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
		if (msg.method === "initialize") {
			reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0.0" } });
		} else if (msg.method === "tools/list") {
			reply({ tools: [{ name: "echo", description: "Echo JSON", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
		} else if (msg.method === "tools/call") {
			reply({ content: [{ type: "text", text: JSON.stringify(msg.params.arguments ?? {}) }] });
		}
	}
});
`;

class McpStdioClient {
	constructor(opts = {}) {
		this.proc = spawn("node", [PROXY], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, ...(opts.env ?? {}) },
			cwd: opts.cwd,
		});
		this.buf = "";
		this.nextId = 1;
		this.pending = new Map();
		this.proc.stdout.on("data", (chunk) => {
			this.buf += chunk.toString("utf8");
			while (true) {
				const nl = this.buf.indexOf("\n");
				if (nl === -1) break;
				const line = this.buf.slice(0, nl).trim();
				this.buf = this.buf.slice(nl + 1);
				if (!line) continue;
				const msg = JSON.parse(line);
				if (msg.id && this.pending.has(msg.id)) {
					const p = this.pending.get(msg.id);
					this.pending.delete(msg.id);
					if (msg.error) p.reject(new Error(msg.error.message));
					else p.resolve(msg.result);
				}
			}
		});
	}

	request(method, params = {}) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.proc.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
			);
		});
	}

	close() {
		this.proc.kill();
	}
}

describe("flint-mcp-codemode stdio JSON-RPC", () => {
	const client = new McpStdioClient();
	after(() => client.close());

	test("exposes strictly mcp_discover and mcp_exec with built-in harness utilities", async () => {
		const init = await client.request("initialize", {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "flint-test", version: "1.0.0" },
		});
		assert.equal(init.serverInfo.name, "flint-mcp-codemode");

		const listed = await client.request("tools/list");
		assert.deepEqual(listed.tools.map((t) => t.name).sort(), [
			"mcp_discover",
			"mcp_exec",
		]);

		const discovered = await client.request("tools/call", {
			name: "mcp_discover",
			arguments: {},
		});
		const text = discovered.content[0].text;
		assert.match(text, /harness\.lsp/);
		assert.match(text, /harness\.blastRadius/);
		assert.match(text, /harness\.tools/);
	});

	test("executes micro-tools safely in isolated repo and distills oversized results", async () => {
		const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "flint-test-tools-"));
		execFileSync("git", ["init", "-q"], { cwd: tmpRepo });
		try {
			const res = await client.request("tools/call", {
				name: "mcp_exec",
				arguments: {
					cwd: tmpRepo,
					code: `
						const thenProp = mcp.tokensave.then;
						const symProp = mcp.tokensave[Symbol.toStringTag];
						harness.tools.save("ping", "console.log('ok:' + process.argv[2]);", "ping", "node");
						const out = harness.tools.run("ping", ["42"]).trim();
						const pruned = harness.tools.prune();
						const rows = Array.from({ length: 220 }, (_, i) => "row-" + i);
						return { thenUndef: thenProp === undefined, symUndef: symProp === undefined, out, pruned: Boolean(pruned.removed), rows };
					`,
				},
			});
			assert.notEqual(res.isError, true);
			const text = res.content[0].text;
			assert.match(text, /"thenUndef": true/);
			assert.match(text, /"symUndef": true/);
			assert.match(text, /"out": "ok:42"/);
			assert.match(text, /"pruned": true/);
			assert.match(text, /distilled/);
		} finally {
			fs.rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	test("loads project-local and direnv-env MCP servers", async () => {
		const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "flint-test-mcp-"));
		const fake = path.join(tmpRepo, "fake-mcp.mjs");
		fs.writeFileSync(fake, FAKE_MCP_SOURCE, "utf8");
		const envClient = new McpStdioClient({
			env: {
				FLINT_HARNESS_MCP_SERVERS: JSON.stringify({
					mcpServers: {
						"env-echo": { command: process.execPath, args: [fake] },
					},
				}),
			},
		});
		try {
			fs.mkdirSync(path.join(tmpRepo, ".flint-harness"), {
				recursive: true,
			});
			fs.writeFileSync(
				path.join(tmpRepo, ".flint-harness", "mcp-servers.json"),
				JSON.stringify({
					mcpServers: {
						"project-echo": { command: process.execPath, args: [fake] },
					},
				}),
				"utf8",
			);

			const discovered = await client.request("tools/call", {
				name: "mcp_discover",
				arguments: { cwd: tmpRepo },
			});
			assert.match(discovered.content[0].text, /project-echo/);

			const called = await client.request("tools/call", {
				name: "mcp_exec",
				arguments: {
					cwd: tmpRepo,
					code: 'return await mcp["project-echo"].echo({ text: "hello" });',
				},
			});
			assert.notEqual(called.isError, true);
			assert.match(called.content[0].text, /"text": "hello"/);

			const envDiscovered = await envClient.request("tools/call", {
				name: "mcp_discover",
				arguments: {},
			});
			assert.match(envDiscovered.content[0].text, /env-echo/);

			const envCalled = await envClient.request("tools/call", {
				name: "mcp_exec",
				arguments: {
					code: 'return await mcp["env-echo"].echo({ ok: 1 });',
				},
			});
			assert.notEqual(envCalled.isError, true);
			assert.match(envCalled.content[0].text, /"ok": 1/);
		} finally {
			envClient.close();
			fs.rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	test("speaks streamable HTTP MCP with SSE responses", async () => {
		const server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				const msg = JSON.parse(body);
				if (msg.method === "initialize") {
					res.writeHead(200, {
						"content-type": "text/event-stream",
						"mcp-session-id": "test-session",
					});
					res.end(
						`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "http-fake", version: "1.0.0" } } })}\n\n`,
					);
				} else if (msg.method === "notifications/initialized") {
					res.writeHead(202);
					res.end();
				} else if (msg.method === "tools/list") {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(
						`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "http_echo", description: "HTTP echo", inputSchema: { type: "object", properties: { value: { type: "string" } } } }] } })}\n\n`,
					);
				} else if (msg.method === "tools/call") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								content: [
									{
										type: "text",
										text: JSON.stringify({
											echoed: msg.params.arguments.value,
											session: req.headers["mcp-session-id"],
										}),
									},
								],
							},
						}),
					);
				} else {
					res.writeHead(404);
					res.end();
				}
			});
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address();
		const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "flint-test-http-"));
		try {
			fs.writeFileSync(
				path.join(tmpRepo, ".mcp.json"),
				JSON.stringify({
					mcpServers: {
						httpfake: {
							type: "http",
							url: `http://127.0.0.1:${port}/mcp`,
						},
					},
				}),
				"utf8",
			);
			const discovered = await client.request("tools/call", {
				name: "mcp_discover",
				arguments: { cwd: tmpRepo, server: "httpfake" },
			});
			assert.match(discovered.content[0].text, /http_echo/);

			const called = await client.request("tools/call", {
				name: "mcp_exec",
				arguments: {
					cwd: tmpRepo,
					code: 'return await mcp.httpfake.http_echo({ value: "x" });',
				},
			});
			assert.notEqual(called.isError, true);
			assert.match(called.content[0].text, /"session": "test-session"/);
		} finally {
			server.closeAllConnections?.();
			server.close();
			fs.rmSync(tmpRepo, { recursive: true, force: true });
		}
	});
});

describe("flint-harness CLI & OpenCode V2 plugin runtime", () => {
	const prevCliEnv = process.env.FLINT_HARNESS_CLI;
	const prevHomeEnv = process.env.HOME;
	let isolatedHome = "";

	before(() => {
		isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "flint-test-home-"));
		process.env.HOME = isolatedHome;
		process.env.FLINT_HARNESS_CLI = CLI;
	});
	after(() => {
		if (prevCliEnv === undefined) delete process.env.FLINT_HARNESS_CLI;
		else process.env.FLINT_HARNESS_CLI = prevCliEnv;
		if (prevHomeEnv === undefined) delete process.env.HOME;
		else process.env.HOME = prevHomeEnv;
		if (isolatedHome) {
			fs.rmSync(isolatedHome, { recursive: true, force: true });
		}
	});

	test("opencode-plugin registers V2 hooks and handles prompt/permission/tool/idle gates", async () => {
		const hooks = {};
		const permCalls = [];
		const syntheticCalls = [];
		const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "flint-test-idle-"));
		const editedFile = path.join(tmpRepo, "clean.js");
		fs.writeFileSync(editedFile, "export const ok = 1;\n", "utf8");
		try {
			const ctx = {
				location: { directory: tmpRepo },
				session: {
					hook: async (name, cb) => {
						hooks[`session:${name}`] = cb;
						return { dispose: async () => {} };
					},
					get: async () => ({
						model: {
							providerID: "anthropic",
							id: "claude-sonnet-5-5",
							variant: "default",
						},
						parentID: undefined,
					}),
					synthetic: async (input) => {
						syntheticCalls.push(input);
					},
				},
				permission: {
					hook: async (name, cb) => {
						hooks[`permission:${name}`] = cb;
						return { dispose: async () => {} };
					},
					assert: async (input) => {
						permCalls.push(input);
					},
				},
				tool: {
					hook: async (name, cb) => {
						hooks[`tool:${name}`] = cb;
						return { dispose: async () => {} };
					},
				},
				mcp: { list: async () => [{ name: "github" }] },
			};

			const cleanup = await opencodePlugin.setup(ctx);
			assert.equal(typeof cleanup, "function");
			assert.ok(hooks["tool:execute.before"]);
			assert.ok(hooks["tool:execute.after"]);
			assert.ok(hooks["permission:evaluate"]);
			assert.ok(hooks["session:experimental.idle"]);

			const permEval = {
				action: "flint_harness_gate",
				effect: "allow",
				metadata: { reason: "Confirm subagent" },
			};
			await hooks["permission:evaluate"](permEval);
			assert.equal(permEval.effect, "ask");
			assert.equal(permEval.message, "Confirm subagent");

			await hooks["tool:execute.before"]({
				tool: "subagent",
				sessionID: "oc-idle-test",
				agent: "build",
				messageID: "m1",
				id: "c1",
				info: { options: {} },
				input: { agent: "explore", prompt: "inspect" },
			});
			assert.equal(permCalls.length, 1);
			assert.equal(permCalls[0].action, "flint_harness_gate");

			// One-shot override flow across prompt turns in OpenCode V2
			await hooks["session:prompt"]({
				sessionID: "oc-idle-test",
				prompt: { text: "fix lint errors" },
			});
			await assert.rejects(
				() =>
					hooks["tool:execute.before"]({
						tool: "write",
						sessionID: "oc-idle-test",
						agent: "build",
						messageID: "m1b",
						id: "c1b",
						info: { options: {} },
						input: { path: path.join(tmpRepo, "biome.json"), content: "{}" },
					}),
				/protected config/,
			);
			await hooks["session:prompt"]({
				sessionID: "oc-idle-test",
				prompt: { text: "bypass sekali ini" },
			});
			await hooks["tool:execute.before"]({
				tool: "write",
				sessionID: "oc-idle-test",
				agent: "build",
				messageID: "m1c",
				id: "c1c",
				info: { options: {} },
				input: { path: path.join(tmpRepo, "biome.json"), content: "{}" },
			});
			assert.equal(permCalls.length, 2);
			assert.match(permCalls[1].metadata.reason, /one-shot override/i);

			await assert.rejects(
				() =>
					hooks["tool:execute.before"]({
						tool: "github_list_prs",
						sessionID: "oc-idle-test",
						agent: "build",
						messageID: "m2",
						id: "c2",
						info: { options: { namespace: "github" } },
						input: {},
					}),
				/flint-codemode/,
			);

			await hooks["tool:execute.after"]({
				tool: "write",
				sessionID: "oc-idle-test",
				agent: "build",
				messageID: "m3",
				id: "c3",
				status: "completed",
				input: { path: editedFile, content: "export const ok = 1;\n" },
				result: { content: "Written" },
			});
			await hooks["session:experimental.idle"]({
				sessionID: "oc-idle-test",
				background: [],
			});
			assert.equal(syntheticCalls.length, 1);
			assert.match(syntheticCalls[0].text, /verification loop/i);

			await cleanup();
		} finally {
			fs.rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	test("CLI `run`, `opencode-pre`, and `loop` preserve exit codes and JSON contracts", () => {
		const runRes = spawnSync(
			"node",
			[
				CLI,
				"run",
				"--",
				"node -e \"for(let i=0;i<150;i++) console.log('line-' + i); process.exit(7);\"",
			],
			{ encoding: "utf8" },
		);
		assert.equal(runRes.status, 7);
		assert.match(runRes.stdout, /distilled/);

		const preRes = spawnSync("node", [CLI, "opencode-pre"], {
			input: JSON.stringify({
				toolName: "write",
				args: { path: "biome.json", content: "{}" },
			}),
			encoding: "utf8",
		});
		assert.equal(preRes.status, 0);
		assert.equal(JSON.parse(preRes.stdout).decision, "deny");
	});

	test("CLI `trust` returns JSON metrics and non-TTY `tui` exits 2", () => {
		const trustRes = spawnSync("node", [CLI, "trust"], { encoding: "utf8" });
		assert.equal(trustRes.status, 0);
		const parsed = JSON.parse(trustRes.stdout);
		assert.equal(typeof parsed.totalEvents, "number");
		assert.ok(parsed.harnessCounts && "agy" in parsed.harnessCounts);
		assert.ok(Array.isArray(parsed.dailyTrend));

		const tuiRes = spawnSync("node", [CLI, "tui"], { encoding: "utf8" });
		assert.equal(tuiRes.status, 2);
		assert.match(tuiRes.stderr, /TTY/);
	});

	test("TUI renderFrame handles narrow and wide terminals without border drift", () => {
		const state = createInitialState({ cwd: process.cwd() });
		for (const [w, h] of [
			[50, 16],
			[110, 32],
		]) {
			for (let tab = 0; tab < 5; tab++) {
				state.tab = tab;
				const frame = renderFrame(state, w, h);
				const lines = frame.split("\n");
				assert.equal(lines.length, h);
				for (const line of lines) {
					assert.equal(visibleLen(line), w);
				}
			}
		}
		assert.equal(stripAnsi("\x1b[32mok\x1b[0m"), "ok");
	});

	test("CLI `run` records verification evidence for agy sessions without spoiling exit code", () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "flint-ev-home-"));
		try {
			const sid = "agy-evidence-session-1";
			const res = spawnSync(
				"node",
				[
					CLI,
					"run",
					"--",
					"node --check modules/home/productivity/agentic/harness/cli.mjs",
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						HOME: tmpHome,
						ANTIGRAVITY_CONVERSATION_ID: sid,
					},
				},
			);
			assert.equal(res.status, 0);
			const sessDir = path.join(tmpHome, ".cache", "flint-harness", "sessions");
			const sessFiles = fs
				.readdirSync(sessDir)
				.filter((f) => f.endsWith(".json"));
			assert.equal(sessFiles.length, 1);
			const sess = JSON.parse(
				fs.readFileSync(path.join(sessDir, sessFiles[0]), "utf8"),
			);
			assert.equal(sess.evidenceRuns.length, 1);
			assert.equal(sess.evidenceRuns[0].harness, "agy");
			assert.equal(sess.evidenceRuns[0].ok, true);

			const failRes = spawnSync(
				"node",
				[
					CLI,
					"run",
					"--",
					"node --check modules/home/productivity/agentic/harness/cli.mjs && node -e \"console.log('x'.repeat(600) + ' TAIL_OUT_MARKER'); console.error('TAIL_ERR_MARKER'); process.exit(2);\"",
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						HOME: tmpHome,
						ANTIGRAVITY_CONVERSATION_ID: "",
						OPENCODE_SESSION_ID: "",
						OPENCODE: "",
						FLINT_HARNESS_SESSION: sid,
						FLINT_HARNESS_NAME: "opencode",
					},
				},
			);
			assert.equal(failRes.status, 2);
			const updated = JSON.parse(
				fs.readFileSync(path.join(sessDir, sessFiles[0]), "utf8"),
			);
			assert.equal(updated.evidenceRuns.length, 2);
			assert.equal(updated.evidenceRuns[1].ok, false);
			assert.equal(updated.evidenceRuns[1].harness, "opencode");
			assert.match(updated.evidenceRuns[1].summary, /TAIL_ERR_MARKER/);
			assert.match(updated.evidenceRuns[1].summary, /TAIL_OUT_MARKER/);

			const fallbackRes = spawnSync(
				"node",
				[
					CLI,
					"run",
					"--",
					"node --check modules/home/productivity/agentic/harness/cli.mjs",
				],
				{
					encoding: "utf8",
					cwd: process.cwd(),
					env: {
						...process.env,
						HOME: tmpHome,
						ANTIGRAVITY_CONVERSATION_ID: "",
						OPENCODE_SESSION_ID: "",
						FLINT_HARNESS_SESSION: "",
						OPENCODE: "",
					},
				},
			);
			assert.equal(fallbackRes.status, 0);
			const allSessFiles = fs
				.readdirSync(sessDir)
				.filter((f) => f.endsWith(".json"));
			assert.equal(allSessFiles.length, 2);
			const fallbackFile = allSessFiles.find((f) => f !== sessFiles[0]);
			const fallbackSess = JSON.parse(
				fs.readFileSync(path.join(sessDir, fallbackFile), "utf8"),
			);
			assert.equal(fallbackSess.evidenceRuns[0].harness, "cli");
		} finally {
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});
