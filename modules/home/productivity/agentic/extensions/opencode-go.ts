import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const EFFORT_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

function fmtTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 100000) return `${(n / 1000).toFixed(1)}k`;
	return `${Math.round(n / 1000)}k`;
}

export default function opencodeGoExtension(pi: ExtensionAPI) {
	function renderStatus(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		const model = ctx.model;
		const provider = model?.provider ?? "unknown";
		const modelId = model?.id ?? "none";
		const effort = pi.getThinkingLevel();
		const usage = ctx.getContextUsage();
		const ctxWin = model?.contextWindow ?? usage?.contextWindow ?? 0;
		const used = usage?.tokens ?? 0;
		const pct =
			ctxWin > 0 && usage?.tokens != null
				? `${((used / ctxWin) * 100).toFixed(1)}%`
				: "0%";
		const ctxText =
			ctxWin > 0 ? `${fmtTokens(used)}/${fmtTokens(ctxWin)} (${pct})` : "n/a";

		const badge = provider === "opencode-go" ? "OpenCode Go" : provider;
		ctx.ui.setStatus(
			"opencode-go",
			`${badge}: ${modelId} | effort: ${effort} | ctx: ${ctxText}`,
		);
	}

	pi.on("session_start", (_e, ctx) => renderStatus(ctx));
	pi.on("session_compact", (_e, ctx) => renderStatus(ctx));
	pi.on("model_select", (_e, ctx) => renderStatus(ctx));
	pi.on("turn_end", (_e, ctx) => renderStatus(ctx));
	pi.on("thinking_level_select", (_e, ctx) => renderStatus(ctx));

	pi.registerCommand("effort", {
		description:
			"Set or view reasoning effort (off, minimal, low, medium, high, xhigh, max)",
		handler: async (args, ctx) => {
			const raw = args.trim().toLowerCase();
			if (!raw) {
				if (ctx.hasUI) {
					ctx.ui.notify(`Current effort: ${pi.getThinkingLevel()}`, "info");
				}
				return;
			}
			const matched = EFFORT_LEVELS.find((lvl) => lvl === raw);
			if (!matched) {
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Invalid effort "${raw}". Valid: ${EFFORT_LEVELS.join(", ")}`,
						"warning",
					);
				}
				return;
			}
			pi.setThinkingLevel(matched);
			renderStatus(ctx);
			if (ctx.hasUI) {
				ctx.ui.notify(`Reasoning effort set to ${matched}`, "info");
			}
		},
	});

	pi.registerCommand("go-info", {
		description: "Show OpenCode Go model context window and token usage",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			const m = ctx.model;
			const u = ctx.getContextUsage();
			const lines = [
				`Provider: ${m?.provider ?? "none"}`,
				`Model: ${m?.id ?? "none"}`,
				`Reasoning: ${m?.reasoning ? "supported" : "standard"} (active: ${pi.getThinkingLevel()})`,
				`Context Window: ${m?.contextWindow ?? u?.contextWindow ?? "unknown"}`,
				`Used Tokens: ${u?.tokens ?? 0}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
