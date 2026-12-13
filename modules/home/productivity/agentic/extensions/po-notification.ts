import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function poNotificationExtension(pi: ExtensionAPI) {
  let startMs = 0;

  pi.on("session_start", () => {
    startMs = 0;
  });

  pi.on("agent_start", () => {
    startMs = Date.now();
  });

  pi.on("agent_settled", () => {
    const secs = startMs ? Math.round((Date.now() - startMs) / 1000) : 0;
    startMs = 0;
    if (secs < 5) return;
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
    execFile(
      "notify-send",
      [
        "-u",
        "normal",
        "-i",
        "utilities-terminal",
        "Pi Agent",
        `Finished task (${secs}s)`,
      ],
      () => {
        // Ignore if notify-send is unavailable
      },
    );
  });
}
