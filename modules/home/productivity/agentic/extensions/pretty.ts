import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export default function prettyExtension(pi: ExtensionAPI) {
  const active = new Map<string, string>();

  function render(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (active.size === 0) {
      ctx.ui.setStatus("pretty-tool", undefined);
      return;
    }
    const names = Array.from(new Set(active.values())).join(", ");
    ctx.ui.setStatus("pretty-tool", `running: ${names}`);
  }

  function clear(ctx: ExtensionContext) {
    active.clear();
    render(ctx);
  }

  pi.on("session_start", (_e, ctx) => clear(ctx));
  pi.on("agent_end", (_e, ctx) => clear(ctx));
  pi.on("agent_settled", (_e, ctx) => clear(ctx));

  pi.on("tool_execution_start", (event, ctx) => {
    active.set(event.toolCallId, event.toolName);
    render(ctx);
  });

  pi.on("tool_execution_end", (event, ctx) => {
    active.delete(event.toolCallId);
    render(ctx);
  });
}
