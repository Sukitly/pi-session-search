import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerResumeSearch } from "../src/command";
import { closeAllDatabases } from "../src/db";
import { registerSessionTools } from "../src/tool";

export default function sessionSearchExtension(pi: ExtensionAPI): void {
  registerResumeSearch(pi);
  registerSessionTools(pi);
  pi.on("session_shutdown", () => {
    closeAllDatabases();
  });
}
