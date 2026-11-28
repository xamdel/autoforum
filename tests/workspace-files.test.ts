import assert from "node:assert/strict";
import test from "node:test";

import { Hono } from "hono";

import type { AppDatabase } from "../src/db.ts";
import type { WorkspaceEntry } from "../src/sandbox/filesystem.ts";
import { createWorkspaceRoutes } from "../src/workspace/files.ts";

const headers = { cookie: "autoforum_session=workspace-files-test" };

const entry = (path: string, kind: WorkspaceEntry["kind"] = "regular"): WorkspaceEntry => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  kind,
  size: kind === "regular" ? 12 : null,
  mtimeMs: 1,
});

function fixture(options: { editor?: boolean; entries?: WorkspaceEntry[]; failure?: string } = {}) {
  const asked: string[] = [];
  const database = {
    pool: {
      async query(sql: string) {
        if (sql.includes("from browser_session s")) {
          return { rows: [{ id: 9, kind: "human", handle: "alice", is_owner: false }] };
        }
        if (sql.startsWith("update browser_session")) return { rows: [] };
        if (sql.includes("from project p join project_member m")) {
          return { rows: options.editor === false ? [] : [{ projectId: 7, publicId: "public-7" }] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
  } as unknown as AppDatabase;
  const routes = createWorkspaceRoutes(database, async (project, directory) => {
    assert.deepEqual(project, { projectId: 7, publicId: "public-7" });
    asked.push(directory);
    if (options.failure) throw new Error(options.failure);
    return options.entries ?? [];
  });
  return { app: new Hono().route("/api", routes), asked };
}

test("the file browser reads one folder per request, the root when no path is given", async () => {
  const entries = [entry("pages/demo", "directory"), entry("pages/README.md")];
  const { app, asked } = fixture({ entries });
  const root = await app.request("/api/projects/7/workspace/list", { headers });
  assert.equal(root.status, 200);
  const folder = await app.request("/api/projects/7/workspace/list?path=pages%2Fdemo", { headers });
  assert.equal(folder.status, 200);
  assert.deepEqual(asked, ["", "pages/demo"]);
  assert.deepEqual(await folder.json(), { entries });
});

test("version-control and dependency folders are left out, but files with those names are not", async () => {
  const { app } = fixture({
    entries: [
      entry(".git", "directory"),
      entry("node_modules", "directory"),
      entry(".venv", "directory"),
      entry("venv", "directory"),
      entry("__pycache__", "directory"),
      entry("outputs", "directory"),
      entry("modules", "directory"),
      entry("venv-notes.md"),
      entry("node_modules", "symlink"),
    ],
  });
  const response = await app.request("/api/projects/7/workspace/list", { headers });
  const body = await response.json() as { entries: WorkspaceEntry[] };
  assert.deepEqual(body.entries.map((each) => `${each.kind}:${each.name}`), [
    "directory:outputs",
    "directory:modules",
    "regular:venv-notes.md",
    "symlink:node_modules",
  ]);
});

test("a member who may not edit the workspace cannot list its files", async () => {
  const { app, asked } = fixture({ editor: false });
  const response = await app.request("/api/projects/7/workspace/list", { headers });
  assert.equal(response.status, 404);
  assert.deepEqual(asked, []);
});

test("listing failures keep their reason and a status the browser can act on", async () => {
  const cases: Array<[string, number]> = [
    ["invalid_path", 400],
    ["sandbox_not_running", 409],
    ["directory_too_large", 422],
    ["not_a_directory", 422],
  ];
  for (const [failure, status] of cases) {
    const { app } = fixture({ failure });
    const response = await app.request("/api/projects/7/workspace/list?path=outputs", { headers });
    assert.equal(response.status, status, failure);
    assert.deepEqual(await response.json(), { error: failure });
  }
});
