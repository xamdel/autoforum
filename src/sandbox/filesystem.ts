import path from "node:path";

import { z } from "zod";

import type { AppDatabase } from "../db.ts";
import { runSandboxCommand } from "./execution.ts";
import type { ProjectSandboxIdentity } from "./lifecycle.ts";

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const base64Schema = z.string().refine((value) => {
  try { return Buffer.from(value, "base64").toString("base64") === value; } catch { return false; }
});
const entrySchema = z.object({
  path: z.string(),
  name: z.string(),
  kind: z.enum(["regular", "directory", "symlink", "special"]),
  size: z.number().int().nonnegative().nullable(),
  mtimeMs: z.number().nonnegative(),
}).strict();
const fileSchema = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  sha256: sha256Schema,
  content: base64Schema,
}).strict();
export const workspacePageSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  title: z.string().min(1).max(100),
  description: z.string().max(240),
  icon: z.string().max(8),
}).strict();
const workspaceShellStatusSchema = z.object({
  revision: z.number().int().nonnegative(),
  buildNumber: z.number().int().nonnegative(),
  building: z.boolean(),
  error: z.string().max(64 * 1024).nullable(),
  pages: z.array(workspacePageSchema).max(100),
}).strict();
const workspaceBuildReportSchema = z.object({
  state: z.enum(["passed", "failed", "pending", "unavailable", "not_applicable"]),
  revision: z.number().int().nonnegative().nullable(),
  buildNumber: z.number().int().nonnegative().nullable(),
  error: z.string().max(64 * 1024).nullable(),
}).strict();

export interface WorkspaceEntry extends z.infer<typeof entrySchema> {}
export interface WorkspaceFile {
  path: string;
  size: number;
  sha256: string;
  bytes: Buffer;
}

const catalogEntrySchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().min(1).max(240).nullable(),
  modules: z.array(z.string().min(1).max(255)).max(64).optional(),
}).strict();

export const workspaceCatalogSchema = z.object({
  pages: z.array(catalogEntrySchema).max(100),
  modules: z.array(catalogEntrySchema).max(100),
}).strict();

export interface WorkspaceCatalog extends z.infer<typeof workspaceCatalogSchema> {}

export type WorkspaceShellStatus = z.infer<typeof workspaceShellStatusSchema>;
export type WorkspaceBuildReport = z.infer<typeof workspaceBuildReportSchema>;

export function normalizeWorkspacePath(value: string, allowRoot = false): string {
  if (typeof value !== "string" || value.includes("\\") || value.includes("\0")) throw new Error("invalid_path");
  if (allowRoot && value === "") return "";
  if (!value || path.posix.isAbsolute(value) || /^[A-Za-z]:\//.test(value)) throw new Error("invalid_path");
  const normalized = path.posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized !== value) throw new Error("invalid_path");
  return normalized;
}

async function invoke(project: ProjectSandboxIdentity, request: Record<string, unknown>): Promise<unknown> {
  const encodedRequest = Buffer.from(JSON.stringify(request)).toString("base64url");
  if (encodedRequest.length > 1024 * 1024) throw new Error("filesystem_request_too_large");
  const result = await runSandboxCommand(project, {
    argv: ["node", "/usr/local/bin/autoforum-filesystem.mjs", encodedRequest],
    timeoutMs: 30_000,
    maxOutputBytes: 96 * 1024 * 1024,
  });
  let envelope: unknown;
  try {
    envelope = JSON.parse(result.stdout.toString("utf8"));
  } catch {
    throw new Error("invalid_filesystem_response");
  }
  const parsed = z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), result: z.unknown() }).strict(),
    z.object({ ok: z.literal(false), error: z.string().min(1).max(500) }).strict(),
  ]).safeParse(envelope);
  if (!parsed.success) throw new Error("invalid_filesystem_response");
  if (!parsed.data.ok) throw new Error(parsed.data.error);
  if (result.exitCode !== 0) throw new Error("filesystem_command_failed");
  return parsed.data.result;
}

export async function listWorkspaceDirectory(project: ProjectSandboxIdentity, value = ""): Promise<WorkspaceEntry[]> {
  const directory = normalizeWorkspacePath(value, true);
  const parsed = z.object({ entries: z.array(entrySchema).max(2_000) }).strict().parse(
    await invoke(project, { operation: "list", path: directory }),
  );
  for (const entry of parsed.entries) {
    const expectedParent = path.posix.dirname(entry.path);
    if (entry.name.includes("/") || entry.name.includes("\\") || entry.name === "." || entry.name === "..") throw new Error("invalid_filesystem_response");
    if ((directory || ".") !== expectedParent) throw new Error("invalid_filesystem_response");
    normalizeWorkspacePath(entry.path);
  }
  return parsed.entries;
}

export async function readWorkspaceFile(
  project: ProjectSandboxIdentity,
  value: string,
  maxBytes = 2 * 1024 * 1024,
): Promise<WorkspaceFile> {
  const logical = normalizeWorkspacePath(value);
  const parsed = fileSchema.parse(await invoke(project, { operation: "read", path: logical, maxBytes }));
  if (parsed.path !== logical) throw new Error("invalid_filesystem_response");
  const bytes = Buffer.from(parsed.content, "base64");
  if (bytes.length !== parsed.size) throw new Error("invalid_filesystem_response");
  return { path: parsed.path, size: parsed.size, sha256: parsed.sha256, bytes };
}

export async function writeWorkspaceFile(
  project: ProjectSandboxIdentity,
  value: string,
  bytes: Uint8Array,
  expectedSha256?: string,
) {
  const logical = normalizeWorkspacePath(value);
  if (bytes.byteLength > 512 * 1024) throw new Error("file_too_large");
  if (expectedSha256 && !sha256Schema.safeParse(expectedSha256).success) throw new Error("invalid_hash");
  return z.object({
    path: z.literal(logical),
    size: z.number().int().nonnegative(),
    sha256: sha256Schema,
    build: workspaceBuildReportSchema.optional(),
  }).strict().parse(
    await invoke(project, {
      operation: "write",
      path: logical,
      content: Buffer.from(bytes).toString("base64"),
      ...(expectedSha256 ? { expectedSha256 } : {}),
    }),
  );
}

/** Reads the workspace shell's latest completed build and any live diagnostic. */
export async function readWorkspaceShellStatus(project: ProjectSandboxIdentity): Promise<WorkspaceShellStatus> {
  return workspaceShellStatusSchema.parse(await invoke(project, { operation: "status" }));
}

export async function collectWorkspaceFiles(
  project: ProjectSandboxIdentity,
  values: string[],
  limits: { maxFileBytes?: number; maxTotalBytes?: number } = {},
): Promise<{ files: WorkspaceFile[]; totalBytes: number }> {
  const paths = values.map((value) => normalizeWorkspacePath(value));
  const parsed = z.object({ files: z.array(fileSchema).max(1_000), totalBytes: z.number().int().nonnegative() }).strict().parse(
    await invoke(project, { operation: "collect", paths, ...limits }),
  );
  const expected = new Set(paths);
  const files = parsed.files.map((file) => {
    if (!expected.delete(file.path)) throw new Error("invalid_filesystem_response");
    const bytes = Buffer.from(file.content, "base64");
    if (bytes.length !== file.size) throw new Error("invalid_filesystem_response");
    return { path: file.path, size: file.size, sha256: file.sha256, bytes };
  });
  if (expected.size) throw new Error("invalid_filesystem_response");
  if (files.reduce((total, file) => total + file.size, 0) !== parsed.totalBytes) throw new Error("invalid_filesystem_response");
  return { files, totalBytes: parsed.totalBytes };
}

export async function workspaceUsage(project: ProjectSandboxIdentity) {
  return z.object({ files: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() }).strict().parse(
    await invoke(project, { operation: "usage" }),
  );
}

/** Reads the bounded, project-authored catalog injected into Scribe and forum-agent context. */
export async function readWorkspaceCatalog(project: ProjectSandboxIdentity): Promise<WorkspaceCatalog> {
  return workspaceCatalogSchema.parse(await invoke(project, { operation: "catalog" }));
}

/** Reads the last cached workspace catalog from project.settings for when the sandbox is asleep. */
export async function readCachedWorkspaceCatalog(
  database: AppDatabase,
  projectId: number,
): Promise<WorkspaceCatalog | null> {
  const result = await database.pool.query<{ catalog: unknown }>(
    `select settings -> 'workspaceCatalog' as catalog from project where row_id = $1`,
    [projectId],
  ).catch(() => null);
  const parsed = workspaceCatalogSchema.safeParse(result?.rows[0]?.catalog);
  return parsed.success ? parsed.data : null;
}

/** Stores a fresh workspace catalog snapshot in project.settings (best-effort). */
export async function cacheWorkspaceCatalog(
  database: AppDatabase,
  projectId: number,
  catalog: WorkspaceCatalog,
): Promise<void> {
  await database.pool.query(
    `update project
        set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{workspaceCatalog}', $2::jsonb, true)
      where row_id = $1`,
    [projectId, JSON.stringify(catalog)],
  ).catch(() => undefined);
}

/** Reads the live workspace catalog when the sandbox is running, falling back to the cached snapshot when stopped. */
export async function resolveWorkspaceCatalog(
  database: AppDatabase,
  project: ProjectSandboxIdentity,
): Promise<WorkspaceCatalog | null> {
  try {
    const live = await readWorkspaceCatalog(project);
    await cacheWorkspaceCatalog(database, project.projectId, live);
    return live;
  } catch {
    return readCachedWorkspaceCatalog(database, project.projectId);
  }
}

const CODE_REF_PATTERN = /^(page|module):([a-z0-9][a-z0-9_-]{0,63})$/;
const AGENT_CODE_READ_LIMIT = 32 * 1024;
const AGENT_CODE_LIST_LIMIT = 100;

function isWorkspaceAsleepError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /sandbox_not_running|sandbox_not_created|is not running|no such container|container .* not found/i.test(message);
}

/**
 * Read-only code inspection scoped strictly to `pages/<slug>/` or `modules/<name>/`.
 * Never starts a stopped sandbox; returns a polite `workspace_asleep` status instead.
 */
export async function inspectScopedWorkspaceCode(
  project: ProjectSandboxIdentity,
  input: { ref: string; file?: string },
  io: {
    listDirectory?: typeof listWorkspaceDirectory;
    readFile?: typeof readWorkspaceFile;
  } = {},
) {
  const match = CODE_REF_PATTERN.exec(input.ref.trim());
  if (!match) throw new Error("invalid_code_ref: expected 'page:<slug>' or 'module:<name>'");
  const rootDir = match[1] === "page" ? `pages/${match[2]}` : `modules/${match[2]}`;
  const listDir = io.listDirectory ?? listWorkspaceDirectory;
  const readOne = io.readFile ?? readWorkspaceFile;

  try {
    if (input.file !== undefined && input.file.trim() !== "") {
      const relative = normalizeWorkspacePath(input.file.trim());
      if (relative.split("/").some((part) => part === "node_modules" || part.startsWith("."))) {
        throw new Error("invalid_code_file_path");
      }
      const loaded = await readOne(project, `${rootDir}/${relative}`, AGENT_CODE_READ_LIMIT);
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(loaded.bytes);
      } catch {
        throw new Error("workspace_file_is_not_utf8");
      }
      return {
        status: "ok" as const,
        ref: input.ref,
        file: relative,
        size: loaded.size,
        content,
      };
    }

    const files: Array<{ path: string; size: number | null }> = [];
    const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
    while (queue.length && files.length < AGENT_CODE_LIST_LIMIT) {
      const current = queue.shift()!;
      const entries = await listDir(project, current.dir);
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        if (entry.kind === "directory") {
          if (current.depth < 3) queue.push({ dir: entry.path, depth: current.depth + 1 });
        } else if (entry.kind === "regular") {
          files.push({ path: entry.path.slice(rootDir.length + 1), size: entry.size });
          if (files.length >= AGENT_CODE_LIST_LIMIT) break;
        }
      }
    }
    files.sort((left, right) => left.path.localeCompare(right.path));
    return { status: "ok" as const, ref: input.ref, files };
  } catch (error) {
    if (isWorkspaceAsleepError(error)) {
      return {
        status: "workspace_asleep" as const,
        ref: input.ref,
        message: "The project workspace sandbox is currently asleep, so source code cannot be inspected right now. Rely on the catalog descriptions and published results, or note what should be checked once the workspace is running.",
      };
    }
    throw error;
  }
}
