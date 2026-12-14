import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import opencodePlugin from "../harness/opencode-plugin.mjs";

const CLI = path.resolve("modules/home/productivity/agentic/harness/cli.mjs");
const PROXY = path.resolve(
	"modules/home/productivity/agentic/harness/mcp-codemode-proxy.mjs",
);

class McpStdioClient {
	constructor() {
		this.proc = spawn("node", [PROXY], { stdio: ["pipe", "pipe", "pipe"] });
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
});
