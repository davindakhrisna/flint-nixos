import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

interface PromptUsage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export default function cacheHitPredictorExtension(pi: ExtensionAPI) {
  let lastLane = "";
  let lastPromptTokens = 0;

  function reset(ctx: ExtensionContext) {
    lastLane = "";
    lastPromptTokens = 0;
    if (ctx.hasUI) ctx.ui.setStatus("cache-hit", undefined);
  }

  function currentLane(ctx: ExtensionContext): string {
    return `${ctx.model?.provider ?? "?"}/${ctx.model?.id ?? "?"}:${pi.getThinkingLevel()}`;
  }

  pi.on("session_start", (_e, ctx) => reset(ctx));
  pi.on("session_tree", (_e, ctx) => reset(ctx));

  pi.on("turn_end", (event, ctx) => {
    const lane = currentLane(ctx);
    const msg = event.message;
    const usage: PromptUsage | undefined =
      msg && "usage" in msg
        ? (msg.usage as PromptUsage | undefined)
        : undefined;
    const input = usage?.input ?? 0;
    const cacheRead = usage?.cacheRead ?? 0;
    const cacheWrite = usage?.cacheWrite ?? 0;
    const totalPrompt = input + cacheRead + cacheWrite;

    lastLane = lane;
    lastPromptTokens = totalPrompt;
    if (ctx.hasUI && totalPrompt > 0) {
      const hitPct = Math.min(100, (cacheRead / totalPrompt) * 100).toFixed(0);
      ctx.ui.setStatus("cache-hit", `cache: ${hitPct}%`);
    }
  });

  function checkSwitch(ctx: ExtensionContext) {
    if (!ctx.hasUI || !lastLane || lastPromptTokens === 0) return;
    const next = currentLane(ctx);
    if (next !== lastLane) {
      ctx.ui.notify(
        `Cache lane changed (${lastLane} -> ${next}): prefix cache may miss on next turn.`,
        "warning",
      );
    }
  }

  pi.on("model_select", (_e, ctx) => checkSwitch(ctx));
  pi.on("thinking_level_select", (_e, ctx) => checkSwitch(ctx));
}
