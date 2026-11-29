import path from "node:path";

import { Hono, type Context } from "hono";

import { readBrowserUser } from "../auth/browser.ts";
import type { AppDatabase } from "../db.ts";
import { listWorkspaceDirectory, readWorkspaceFile, readWorkspaceShellStatus, workspaceUsage, type WorkspaceEntry } from "../sandbox/filesystem.ts";
import type { ProjectSandboxIdentity } from "../sandbox/lifecycle.ts";

/** Folders the file browser leaves out: version control and installed dependencies are not the project's own source. */
const UNLISTED_DIRECTORIES = new Set([".git", "node_modules", ".venv", "venv", "__pycache__"]);

export type WorkspaceDirectoryReader = (project: ProjectSandboxIdentity, directory: string) => Promise<WorkspaceEntry[]>;

async function authorizedProject(
  context: Context,
  database: AppDatabase,
  ownerOnly = false,
): Promise<ProjectSandboxIdentity | "unauthenticated" | "project_not_found"> {
  const actor = await readBrowserUser(context, database);
  if (!actor) return "unauthenticated";
  if (ownerOnly && !actor.isOwner) return "project_not_found";
  const projectId = Number(context.req.param("projectId"));
  if (!Number.isSafeInteger(projectId) || projectId < 1) return "project_not_found";
  const result = await database.pool.query<ProjectSandboxIdentity>(
    `select p.row_id as "projectId", p.public_id as "publicId"
      from project p join project_member m on m.project_id = p.row_id
      join forum_user u on u.row_id = m.user_id
      where p.row_id = $1 and m.user_id = $2 and u.disabled_at is null
        and (u.is_owner or m.can_edit_workspace)`,
    [projectId, actor.id],
  );
  return result.rows[0] ?? "project_not_found";
}

function authorizationResponse(context: Context, result: string) {
  return result === "unauthenticated"
    ? context.json({ error: result }, 401)
    : context.json({ error: result }, 404);
}

function workspaceFailure(context: Context, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const status = message.includes("not_running") || message.includes("not_created") ? 409 : message.includes("invalid_path") ? 400 : 422;
  return context.json({ error: message }, status as 400 | 409 | 422);
}

export function createWorkspaceRoutes(database: AppDatabase, readDirectory: WorkspaceDirectoryReader = listWorkspaceDirectory) {
  const routes = new Hono();

  routes.get("/projects/:projectId/workspace/build-status", async (context) => {
    const project = await authorizedProject(context, database, true);
    if (typeof project === "string") return authorizationResponse(context, project);
    try {
      const { building, buildNumber, error } = await readWorkspaceShellStatus(project);
      return context.json({ building, buildNumber, error });
    } catch (error) {
      return workspaceFailure(context, error);
    }
  });

  // One folder per request (the root when no path is given). The browser asks for a folder when it is opened, so
  // how much a workspace holds in total never decides whether its files can be browsed.
  routes.get("/projects/:projectId/workspace/list", async (context) => {
    const project = await authorizedProject(context, database);
    if (typeof project === "string") return authorizationResponse(context, project);
    try {
      const entries = await readDirectory(project, context.req.query("path") ?? "");
      return context.json({
        entries: entries.filter((entry) => !(entry.kind === "directory" && UNLISTED_DIRECTORIES.has(entry.name))),
      });
    } catch (error) {
      return workspaceFailure(context, error);
    }
  });

  routes.get("/projects/:projectId/workspace/file", async (context) => {
    const project = await authorizedProject(context, database);
    if (typeof project === "string") return authorizationResponse(context, project);
    const requestedPath = context.req.query("path");
    if (!requestedPath) return context.json({ error: "path_required" }, 400);
    try {
      const file = await readWorkspaceFile(project, requestedPath);
      let text: string | undefined;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes); } catch { /* binary */ }
      return context.json({
        path: file.path,
        size: file.size,
        sha256: file.sha256,
        ...(text === undefined ? { encoding: "base64", content: file.bytes.toString("base64") } : { encoding: "utf8", content: text }),
      });
    } catch (error) {
      return workspaceFailure(context, error);
    }
  });

  routes.get("/projects/:projectId/workspace/download", async (context) => {
    const project = await authorizedProject(context, database);
    if (typeof project === "string") return authorizationResponse(context, project);
    const requestedPath = context.req.query("path");
    if (!requestedPath) return context.json({ error: "path_required" }, 400);
    try {
      const file = await readWorkspaceFile(project, requestedPath, 16 * 1024 * 1024);
      const filename = path.posix.basename(file.path);
      return new Response(Uint8Array.from(file.bytes), {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(file.size),
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "x-content-type-options": "nosniff",
        },
      });
    } catch (error) {
      return workspaceFailure(context, error);
    }
  });

  routes.get("/projects/:projectId/workspace/usage", async (context) => {
    const project = await authorizedProject(context, database);
    if (typeof project === "string") return authorizationResponse(context, project);
    try { return context.json(await workspaceUsage(project)); }
    catch (error) { return workspaceFailure(context, error); }
  });

  return routes;
}
