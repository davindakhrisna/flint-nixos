import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function schedulePromptExtension(pi: ExtensionAPI) {
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function clearTimers() {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  }

  pi.on("session_start", () => clearTimers());
  pi.on("session_shutdown", () => clearTimers());

  function enqueue(seconds: number, prompt: string): number {
    const clamped = Number.isFinite(seconds)
      ? Math.min(Math.max(Math.round(seconds), 1), 86400)
      : 1;
    const timer = setTimeout(() => {
      timers.delete(timer);
      pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    }, clamped * 1000);
    timers.add(timer);
    return clamped;
  }

  pi.registerCommand("schedule", {
    description: "Schedule a follow-up prompt (/schedule <seconds> <prompt>)",
    handler: async (args, ctx) => {
      const m = args.trim().match(/^(\d+)\s+([\s\S]+)$/);
      if (!m) {
        if (ctx.hasUI) {
          ctx.ui.notify("Usage: /schedule <seconds> <prompt>", "warning");
        }
        return;
      }
      const clamped = enqueue(Number(m[1]), m[2]);
      if (ctx.hasUI) {
        ctx.ui.notify(`Scheduled prompt in ${clamped}s`, "info");
      }
    },
  });

  pi.registerTool(
    defineTool({
      name: "schedule_prompt",
      label: "Schedule Prompt",
      description:
        "Schedule a follow-up prompt to be delivered after N seconds.",
      parameters: Type.Object({
        seconds: Type.Number({ description: "Delay in seconds (1-86400)" }),
        prompt: Type.String({ description: "Prompt text to deliver" }),
      }),
      async execute(_id, params) {
        const clamped = enqueue(params.seconds, params.prompt);
        return {
          content: [
            {
              type: "text",
              text: `Scheduled follow-up prompt in ${clamped}s.`,
            },
          ],
          details: { seconds: clamped },
        };
      },
    }),
  );
}
