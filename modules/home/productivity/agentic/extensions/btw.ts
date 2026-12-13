import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function btwExtension(pi: ExtensionAPI) {
  pi.registerCommand("btw", {
    description:
      "Send a side note/question without interrupting the current run (/btw <message>)",
    handler: async (args, ctx) => {
      const msg = args.trim();
      if (!msg) {
        if (ctx.hasUI) ctx.ui.notify("Usage: /btw <message>", "warning");
        return;
      }
      pi.sendUserMessage(`[BTW] ${msg}`, { deliverAs: "followUp" });
      if (ctx.hasUI) ctx.ui.notify("Queued BTW follow-up.", "info");
    },
  });
}
