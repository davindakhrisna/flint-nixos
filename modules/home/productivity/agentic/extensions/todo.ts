import { StringEnum, Type } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

interface TodoItem {
  id: number;
  text: string;
  status: "pending" | "in_progress" | "done";
}

interface TodoState {
  items: TodoItem[];
  nextId: number;
}

export default function todoExtension(pi: ExtensionAPI) {
  let items: TodoItem[] = [];
  let nextId = 1;

  function render(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (items.length === 0) {
      ctx.ui.setWidget("todo", undefined);
      return;
    }
    const icons: Record<TodoItem["status"], string> = {
      pending: "[ ]",
      in_progress: "[~]",
      done: "[x]",
    };
    ctx.ui.setWidget(
      "todo",
      items.map((t) => `${icons[t.status]} #${t.id} ${t.text}`),
    );
  }

  function restore(ctx: ExtensionContext) {
    items = [];
    nextId = 1;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (
        entry.type === "custom" &&
        entry.customType === "todo-state" &&
        entry.data
      ) {
        const data = entry.data as TodoState;
        items = (data.items ?? []).map((t) => ({ ...t }));
        nextId = data.nextId ?? 1;
      }
    }
    render(ctx);
  }

  function persist() {
    pi.appendEntry("todo-state", {
      items: items.map((t) => ({ ...t })),
      nextId,
    } satisfies TodoState);
  }

  pi.on("session_start", (_e, ctx) => restore(ctx));
  pi.on("session_tree", (_e, ctx) => restore(ctx));

  pi.registerTool(
    defineTool({
      name: "todo",
      label: "Todo",
      description: "Manage a live task checklist (add, update, list, clear).",
      parameters: Type.Object({
        action: StringEnum(["add", "update", "list", "clear"] as const),
        text: Type.Optional(
          Type.String({ description: "Task description (for add)" }),
        ),
        id: Type.Optional(Type.Number({ description: "Task ID (for update)" })),
        status: Type.Optional(
          StringEnum(["pending", "in_progress", "done"] as const),
        ),
      }),
      async execute(_id, params, _signal, _onUpdate, ctx) {
        if (params.action === "add") {
          const item: TodoItem = {
            id: nextId++,
            text: params.text ?? "Untitled",
            status: params.status ?? "pending",
          };
          items.push(item);
          persist();
          render(ctx);
          return {
            content: [
              { type: "text", text: `Added #${item.id}: ${item.text}` },
            ],
            details: { item },
          };
        }
        if (params.action === "update") {
          const target = items.find((t) => t.id === params.id);
          if (!target) {
            throw new Error(`Todo #${params.id} not found`);
          }
          if (params.status) target.status = params.status;
          if (params.text) target.text = params.text;
          persist();
          render(ctx);
          return {
            content: [
              {
                type: "text",
                text: `Updated #${target.id} -> ${target.status}`,
              },
            ],
            details: { item: target },
          };
        }
        if (params.action === "clear") {
          items = [];
          persist();
          render(ctx);
          return {
            content: [{ type: "text", text: "Cleared todos." }],
            details: {},
          };
        }
        const text = items.length
          ? items.map((t) => `#${t.id} [${t.status}] ${t.text}`).join("\n")
          : "No todos.";
        return {
          content: [{ type: "text", text }],
          details: { count: items.length },
        };
      },
    }),
  );
}
