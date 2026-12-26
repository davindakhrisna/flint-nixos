import { execFile } from "node:child_process";

async function runHarnessStdin(subcommand, stdinText) {
	const harnessCli = process.env.FLINT_HARNESS_CLI;
	const cmd = harnessCli ? process.execPath : "flint-harness";
	const args = harnessCli ? [harnessCli, subcommand] : [subcommand];
	const child = execFile(cmd, args, {
		encoding: "utf8",
		timeout: subcommand === "opencode-stop" ? 300000 : 120000,
	});
	const resultPromise = new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (d) => {
			stdout += String(d);
		});
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(stdout);
			else {
				reject(
					new Error(stderr || `flint-harness ${subcommand} exited ${code}`),
				);
			}
		});
	});
	child.stdin?.write(stdinText);
	child.stdin?.end();
	const raw = (await resultPromise).trim();
	return raw ? JSON.parse(raw) : {};
}

function callHarness(subcommand, payload) {
	return runHarnessStdin(subcommand, JSON.stringify(payload));
}

function extractResultText(result) {
	if (!result || typeof result !== "object") return "";
	if (typeof result.content === "string") return result.content;
	if (Array.isArray(result.content)) {
		return result.content
			.filter((c) => c && c.type === "text" && typeof c.text === "string")
			.map((c) => c.text)
			.join("\n");
	}
	if (typeof result.output === "string") return result.output;
	return "";
}

function appendToResultContent(result, addition) {
	if (!addition) return result;
	if (Array.isArray(result?.content)) {
		return {
			...result,
			content: [...result.content, { type: "text", text: `\n${addition}` }],
		};
	}
	const base =
		typeof result?.content === "string"
			? result.content
			: extractResultText(result);
	return {
		...result,
		content: base ? `${base}\n\n${addition}` : addition,
	};
}

export default {
	id: "flint-harness",
	async setup(ctx) {
		if (process.env.FLINT_HARNESS_INTERNAL === "1") {
			return () => {};
		}

		const locationDir = ctx.location?.directory ?? process.cwd();
		const sessionSpecs = new Map();
		const sessionPromptSeq = new Map();
		const activeStops = new Set();

		async function getSessionMeta(sessionID) {
			try {
				const s = await ctx.session.get({ sessionID });
				const model = s?.model;
				const variantSuffix =
					model?.variant && model.variant !== "default"
						? `#${model.variant}`
						: "";
				const fullModel = model
					? `${model.providerID}/${model.id}${variantSuffix}`
					: "";
				return {
					provider: model?.providerID ?? "",
					modelName: fullModel,
					isChild: Boolean(s?.parentID),
				};
			} catch {
				return { provider: "", modelName: "", isChild: false };
			}
		}

		async function getMcpServerNames() {
			try {
				const list = await ctx.mcp.list();
				if (Array.isArray(list)) {
					return new Set(list.map((s) => s?.name).filter(Boolean));
				}
				if (list && typeof list === "object") {
					return new Set(Object.keys(list));
				}
			} catch {
				// Ignore MCP discovery failure
			}
			return new Set();
		}

		await ctx.session.hook("prompt", (event) => {
			const text =
				typeof event?.prompt === "string"
					? event.prompt
					: typeof event?.prompt?.text === "string"
						? event.prompt.text
						: "";
			if (event?.sessionID && text) {
				sessionSpecs.set(event.sessionID, text);
				const nextSeq = (sessionPromptSeq.get(event.sessionID) ?? 0) + 1;
				sessionPromptSeq.set(event.sessionID, nextSeq);
				if (sessionSpecs.size > 64) {
					const oldest = sessionSpecs.keys().next().value;
					if (oldest !== undefined) {
						sessionSpecs.delete(oldest);
						sessionPromptSeq.delete(oldest);
					}
				}
			}
		});

		await ctx.permission.hook("evaluate", (event) => {
			if (event.action === "flint_harness_gate" && event.effect !== "deny") {
				event.effect = "ask";
				const reason = event.metadata?.reason;
				if (typeof reason === "string" && reason) {
					event.message = reason;
				}
			}
		});

		await ctx.tool.hook("execute.before", async (event) => {
			if (process.env.FLINT_HARNESS_INTERNAL === "1") return;

			const meta = await getSessionMeta(event.sessionID);
			const ns = event.info?.options?.namespace ?? "";
			const mcpServers = ns ? await getMcpServerNames() : new Set();
			const externalMcpServer =
				ns && ns !== "flint-codemode" && mcpServers.has(ns) ? ns : "";

			const promptText = sessionSpecs.get(event.sessionID) ?? "";
			const promptSeq = sessionPromptSeq.get(event.sessionID) ?? 0;
			const turnId = promptSeq > 0 ? `${promptSeq}:${promptText}` : promptText;

			let res;
			try {
				res = await callHarness("opencode-pre", {
					toolName: event.tool,
					args: event.input,
					namespace: ns,
					externalMcpServer,
					cwd: locationDir,
					sessionId: event.sessionID,
					modelName: meta.modelName,
					lastUserInput: promptText,
					turnId,
				});
			} catch {
				return;
			}

			if (res.decision === "deny") {
				throw new Error(String(res.reason ?? "Blocked by PreHook"));
			}

			if (res.decision === "force_ask") {
				const reason = String(res.reason ?? `Allow "${event.tool}"?`);
				await ctx.permission.assert({
					sessionID: event.sessionID,
					agent: event.agent,
					source: {
						type: "tool",
						messageID: event.messageID,
						id: event.id,
					},
					action: "flint_harness_gate",
					resources: [String(event.tool)],
					metadata: { reason },
				});
			}

			if (
				res.overwrite &&
				typeof res.overwrite === "object" &&
				"command" in res.overwrite &&
				event.input &&
				typeof event.input === "object"
			) {
				const nextCmd = String(res.overwrite.command ?? "");
				if (nextCmd) {
					event.input.command = nextCmd;
				}
			}
		});

		await ctx.tool.hook("execute.after", async (event) => {
			if (process.env.FLINT_HARNESS_INTERNAL === "1") return;

			const isError = event.status === "error";
			const rawText = isError
				? String(event.error?.message ?? "Tool error")
				: extractResultText(event.result);

			if (
				!isError &&
				event.result &&
				(rawText.length > 6000 || rawText.split("\n").length > 120)
			) {
				try {
					const shaped = await runHarnessStdin("shape", rawText);
					if (typeof shaped.text === "string" && shaped.truncated) {
						event.result = { ...event.result, content: shaped.text };
					}
				} catch {
					// Keep original output on shaper failure
				}
			}

			try {
				const res = await callHarness("opencode-post", {
					toolName: event.tool,
					args: event.input,
					harness: "opencode",
					cwd: locationDir,
					sessionId: event.sessionID,
					exitCode: isError
						? 1
						: typeof event.result?.exitCode === "number"
							? event.result.exitCode
							: 0,
					output: rawText.slice(0, 400),
					error: isError ? rawText.slice(0, 300) : undefined,
				});

				if (!isError && event.result) {
					if (res.ok === false && typeof res.message === "string") {
						event.result = appendToResultContent(event.result, res.message);
						return;
					}
					const notes = Array.isArray(res.notes)
						? res.notes.filter((n) => typeof n === "string")
						: [];
					if (notes.length > 0) {
						event.result = appendToResultContent(
							event.result,
							notes.join("\n"),
						);
					}
				}
			} catch {
				// Fail-open
			}
		});

		await ctx.session.hook("experimental.idle", async (event) => {
			if (process.env.FLINT_HARNESS_INTERNAL === "1") return;
			const sessionID = event?.sessionID;
			if (!sessionID || activeStops.has(sessionID)) return;
			if (Array.isArray(event.background) && event.background.length > 0) {
				return;
			}

			activeStops.add(sessionID);
			try {
				const meta = await getSessionMeta(sessionID);
				if (meta.isChild) return;

				const res = await callHarness("opencode-stop", {
					cwd: locationDir,
					sessionId: sessionID,
					terminationReason: "AGENT_END",
					modelName: meta.modelName,
					provider: meta.provider,
					lastUserInput: sessionSpecs.get(sessionID) ?? "",
				});

				if (res.decision === "continue" && typeof res.reason === "string") {
					await ctx.session.synthetic({
						sessionID,
						text: res.reason,
						description: "Flint harness StopHook verification loop",
					});
				}
			} catch {
				// Fail-open
			} finally {
				activeStops.delete(sessionID);
			}
		});

		return () => {};
	},
};
