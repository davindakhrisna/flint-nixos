import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function askUserExtension(pi: ExtensionAPI) {
  pi.registerTool(
    defineTool({
      name: "ask_user",
      label: "Ask User",
      description:
        "Ask the user a multiple-choice or free-text question interactively.",
      parameters: Type.Object({
        question: Type.String({ description: "Question to ask the user" }),
        options: Type.Optional(
          Type.Array(Type.String(), {
            description: "Optional choices. If omitted, prompts for free text.",
          }),
        ),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        if (!ctx.hasUI) {
          throw new Error("Interactive UI unavailable in headless mode.");
        }
        const answer = params.options?.length
          ? await ctx.ui.select(params.question, params.options, { signal })
          : await ctx.ui.input(params.question, undefined, { signal });
        if (answer === undefined) {
          return {
            content: [{ type: "text", text: "User cancelled prompt." }],
            details: { cancelled: true },
          };
        }
        return {
          content: [{ type: "text", text: `User answered: ${answer}` }],
          details: { answer },
        };
      },
    }),
  );
}
