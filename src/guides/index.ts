import { readFileSync } from "node:fs";

const WORKSPACE_GUIDE_URL = new URL("./workspace.md", import.meta.url);

export function readWorkspaceGuide(): string {
  return readFileSync(WORKSPACE_GUIDE_URL, "utf8").trim();
}
