import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

async function runHarnessStdin(
	subcommand: string,
	stdinText: string,
): Promise<Record<string, unknown>> {
	const child = execFile("flint-harness", [subcommand], {
		encoding: "utf8",
		timeout: subcommand === "pi-stop" ? 180000 : 120000,
	});
	const resultPromise = new Promise<string>((resolve, reject) => {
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
	return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function callHarness(
	subcommand: string,
	payload: unknown,
): Promise<Record<string, unknown>> {
	return runHarnessStdin(subcommand, JSON.stringify(payload));
}

export default function flintHarnessExtension(pi: ExtensionAPI) {
	let currentSessionId = `pi-${Date.now()}`;

	pi.on("session_start", () => {
		currentSessionId = `pi-${Date.now()}`;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (process.env.FLINT_HARNESS_INTERNAL === "1") return undefined;
		try {
			const res = await callHarness("pi-pre", {
				toolName: event.toolName,
				args: event.input,
				cwd: ctx.cwd,
				sessionId: currentSessionId,
			});

			if (res.decision === "deny") {
				return {
					block: true,
					reason: String(res.reason ?? "Blocked by PreHook"),
				};
			}

			if (res.decision === "force_ask") {
				const reason = String(res.reason ?? `Allow "${event.toolName}"?`);
				if (!ctx.hasUI) {
					return { block: true, reason };
				}
				const approved = await ctx.ui.confirm("Flint Harness Gate", reason);
				if (!approved) {
					return { block: true, reason: `User denied: ${reason}` };
				}
			}

			if (
				res.overwrite &&
				typeof res.overwrite === "object" &&
				"command" in res.overwrite &&
				event.toolName === "bash"
			) {
				const nextCmd = String(
					(res.overwrite as { command?: unknown }).command ?? "",
				);
				if (nextCmd) {
					(event.input as { command?: string }).command = nextCmd;
				}
			}
		} catch {
			// Fail-open if harness binary is unavailable
		}
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		if (process.env.FLINT_HARNESS_INTERNAL === "1") return undefined;

		let content = event.content;
		const isError = event.isError;

		const combinedText = content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		if (combinedText.length > 6000 || combinedText.split("\n").length > 120) {
			try {
				const shaped = await runHarnessStdin("shape", combinedText);
				if (typeof shaped.text === "string" && shaped.truncated) {
					content = [{ type: "text", text: shaped.text }];
				}
			} catch {
				// Keep original content on shaper failure
			}
		}

		try {
			const res = await callHarness("pi-post", {
				toolName: event.toolName,
				args: event.input,
				cwd: ctx.cwd,
				sessionId: currentSessionId,
				error: isError ? combinedText.slice(0, 300) : undefined,
			});

			if (res.ok === false && typeof res.message === "string") {
				return {
					content: [...content, { type: "text", text: `\n${res.message}` }],
					isError: true,
				};
			}

			const notes = Array.isArray(res.notes)
				? res.notes.filter((n): n is string => typeof n === "string")
				: [];
			if (notes.length > 0) {
				return {
					content: [
						...content,
						{ type: "text", text: `\n${notes.join("\n")}` },
					],
					isError,
				};
			}
		} catch {
			// Fail-open
		}

		return content !== event.content ? { content, isError } : undefined;
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (process.env.FLINT_HARNESS_INTERNAL === "1") return;
		try {
			const res = await callHarness("pi-stop", {
				cwd: ctx.cwd,
				sessionId: currentSessionId,
				terminationReason: "AGENT_END",
				model: ctx.model?.id ?? "",
				provider: ctx.model?.provider ?? "",
			});

			if (res.needsLoopChoice) {
				if (!ctx.hasUI) return;
				const enable = await ctx.ui.confirm(
					"Verification Loop",
					"Aktifkan verification loop (compiler/tests + fresh-context adversarial review, max 2 putaran) untuk conversation ini?",
				);
				await execFileAsync("flint-harness", [
					"loop",
					"--session",
					currentSessionId,
					enable ? "on" : "off",
				]);
				if (!enable) return;
				const rerun = await callHarness("pi-stop", {
					cwd: ctx.cwd,
					sessionId: currentSessionId,
					terminationReason: "AGENT_END",
					model: ctx.model?.id ?? "",
					provider: ctx.model?.provider ?? "",
				});
				if (rerun.decision === "continue" && typeof rerun.reason === "string") {
					pi.sendUserMessage(rerun.reason, { deliverAs: "followUp" });
				} else if (typeof rerun.summary === "string" && rerun.summary) {
					ctx.ui.notify(rerun.summary, "info");
				}
				return;
			}

			if (res.decision === "continue" && typeof res.reason === "string") {
				pi.sendUserMessage(res.reason, { deliverAs: "followUp" });
			} else if (typeof res.summary === "string" && res.summary && ctx.hasUI) {
				ctx.ui.notify(res.summary, "info");
			}
		} catch {
			// Fail-open
		}
	});

	pi.registerCommand("flint", {
		description:
			"Show Flint harness human-intervention workflow and command guide",
		handler: async (_args, ctx) => {
			try {
				const [{ stdout: guideOut }, { stdout: statusOut }] = await Promise.all(
					[
						execFileAsync("flint-harness", ["guide"]),
						execFileAsync("flint-harness", [
							"loop",
							"--session",
							currentSessionId,
							"status",
						]),
					],
				);
				if (ctx.hasUI) {
					ctx.ui.notify(
						`${guideOut.trim()}\n\nSession status: ${statusOut.trim()}`,
						"info",
					);
				}
			} catch (err) {
				if (ctx.hasUI) {
					ctx.ui.notify(
						err instanceof Error ? err.message : String(err),
						"error",
					);
				}
			}
		},
	});

	pi.registerCommand("verify-loop", {
		description:
			"Toggle verification loop for this session (/verify-loop on|off|ask|status)",
		handler: async (args, ctx) => {
			const mode = args.trim().toLowerCase() || "status";
			try {
				const { stdout } = await execFileAsync("flint-harness", [
					"loop",
					"--session",
					currentSessionId,
					mode,
				]);
				if (ctx.hasUI) ctx.ui.notify(stdout.trim(), "info");
			} catch (err) {
				if (ctx.hasUI) {
					ctx.ui.notify(
						err instanceof Error ? err.message : String(err),
						"error",
					);
				}
			}
		},
	});

	pi.registerCommand("speculate", {
		description:
			"Run Best-of-N parallel git worktree execution (/speculate <N> <prompt>)",
		handler: async (args, ctx) => {
			const m = args.trim().match(/^(\d+)\s+([\s\S]+)$/);
			if (!m) {
				if (ctx.hasUI) {
					ctx.ui.notify("Usage: /speculate <2-4> <prompt>", "warning");
				}
				return;
			}
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Starting Best-of-${m[1]} speculative execution...`,
					"info",
				);
			}
			try {
				const cmdArgs = [
					"speculate",
					"-n",
					m[1],
					"--harness",
					"pi",
					...(ctx.model?.provider ? ["--provider", ctx.model.provider] : []),
					...(ctx.model?.id ? ["--model", ctx.model.id] : []),
					m[2],
				];
				const { stdout } = await execFileAsync("flint-harness", cmdArgs, {
					cwd: ctx.cwd,
					timeout: 360000,
				});
				if (ctx.hasUI) ctx.ui.notify(stdout.trim(), "info");
			} catch (err) {
				if (ctx.hasUI) {
					ctx.ui.notify(
						err instanceof Error ? err.message : String(err),
						"error",
					);
				}
			}
		},
	});
}
