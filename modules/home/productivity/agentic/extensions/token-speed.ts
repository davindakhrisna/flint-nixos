import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function tokenSpeedExtension(pi: ExtensionAPI) {
  let msgStartMs = 0;

  pi.on("session_start", (_e, ctx) => {
    msgStartMs = 0;
    if (ctx.hasUI) ctx.ui.setStatus("token-speed", undefined);
  });

  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") {
      msgStartMs = Date.now();
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant" || msgStartMs === 0) return;
    const elapsedSec = Math.max((Date.now() - msgStartMs) / 1000, 0.05);
    msgStartMs = 0;
    if (!ctx.hasUI) return;
    const output = event.message.usage?.output ?? 0;
    if (output > 0) {
      const tps = (output / elapsedSec).toFixed(1);
      ctx.ui.setStatus("token-speed", `${tps} tok/s`);
    }
  });
}
