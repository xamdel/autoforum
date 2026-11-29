import { Hono } from "hono";
import type { PoolClient } from "pg";
import { z } from "zod";

import { hasExactBrowserOrigin, readBrowserUser, type BrowserUser } from "../auth/browser.ts";
import type { AppDatabase } from "../db.ts";
import { insertResearchObjectives, isProjectMember, researchObjectiveInput } from "../projects.ts";

export interface PendingObjectiveDraft {
  label: string | null;
  body: string;
}

export interface SavedObjectiveDraft extends PendingObjectiveDraft {
  id: number;
  revision: number;
}

export interface ObjectiveDraftSummary {
  id: number;
  revision: number;
  label: string | null;
  opening: string;
}

function normalizeLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function prepareObjectiveDraft(input: { label?: string | null; body: string }): PendingObjectiveDraft {
  const fields = researchObjectiveInput.parse(input);
  return { label: normalizeLabel(fields.label), body: fields.body };
}

export function reviseObjectiveDraft(
  current: SavedObjectiveDraft,
  changes: { label?: string | null; body?: string },
): SavedObjectiveDraft {
  if (changes.label === undefined && changes.body === undefined) throw new Error("draft_edit_empty");
  const fields = researchObjectiveInput.parse({
    label: changes.label === undefined ? current.label : changes.label,
    body: changes.body ?? current.body,
  });
  return { ...current, label: normalizeLabel(fields.label), body: fields.body };
}

export async function saveObjectiveDrafts(
  client: PoolClient,
  messageId: number,
  drafts: PendingObjectiveDraft[],
) {
  const saved: Array<{ id: number }> = [];
  for (const draft of drafts) {
    const result = await client.query<{ id: number }>(
      `insert into objective_draft (message_id, label, body)
       values ($1, $2, $3)
       returning row_id as id`,
      [messageId, draft.label, draft.body],
    );
    saved.push(result.rows[0]!);
  }
  return saved;
}

const ownedDrafts = `from objective_draft d join message m on m.row_id = d.message_id
  join conversation c on c.row_id = m.conversation_id where c.project_id = $1 and c.user_id = $2`;
const columns = `d.row_id as id, d.message_id as "messageId", c.row_id as "conversationId",
  d.label, d.body, d.revision, m.created_at as "createdAt"`;
const revision = z.number().int().positive();

export async function listConversationObjectiveDrafts(
  database: AppDatabase,
  projectId: number,
  userId: number,
  conversationId: number,
): Promise<ObjectiveDraftSummary[]> {
  const result = await database.pool.query<ObjectiveDraftSummary>(
    `select d.row_id as id, d.revision, d.label, left(d.body, 160) as opening
     ${ownedDrafts} and c.row_id = $3 order by d.row_id`,
    [projectId, userId, conversationId],
  );
  return result.rows;
}

export async function readObjectiveDraftForRevision(
  database: AppDatabase,
  projectId: number,
  userId: number,
  summary: ObjectiveDraftSummary,
): Promise<SavedObjectiveDraft> {
  const result = await database.pool.query<SavedObjectiveDraft>(
    `select ${columns} ${ownedDrafts} and d.row_id = $3 and d.revision = $4`,
    [projectId, userId, summary.id, summary.revision],
  );
  if (!result.rows[0]) throw new Error("draft_changed");
  return result.rows[0];
}

/** Both the inline editor and the Scribe can save only the revision they started from. */
export async function updateObjectiveDraft(
  client: Pick<PoolClient, "query">,
  projectId: number,
  userId: number,
  id: number,
  expectedRevision: number,
  data: PendingObjectiveDraft,
): Promise<boolean> {
  const result = await client.query(
    `update objective_draft set label = $5, body = $6, revision = revision + 1
      where row_id in (select d.row_id ${ownedDrafts} and d.row_id = $3) and revision = $4`,
    [projectId, userId, id, expectedRevision, data.label, data.body],
  );
  return result.rowCount === 1;
}

export function createObjectiveDraftRoutes(database: AppDatabase) {
  const routes = new Hono<{ Variables: { actor: BrowserUser; projectId: number } }>()
    .basePath("/projects/:projectId/objective-drafts");

  routes.use("*", async (context, next) => {
    if (context.req.method !== "GET" && !hasExactBrowserOrigin(context)) return context.json({ error: "invalid_origin" }, 403);
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    if (!actor.isOwner) return context.json({ error: "owner_required" }, 403);
    const projectId = Number(context.req.param("projectId"));
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "project_not_found" }, 404);
    }
    context.set("actor", actor);
    context.set("projectId", projectId);
    await next();
  });

  routes.get("/", async (context) => {
    const result = await database.pool.query(
      `select ${columns} ${ownedDrafts} order by d.row_id`,
      [context.var.projectId, context.var.actor.id],
    );
    return context.json({ drafts: result.rows });
  });

  routes.patch("/:id", async (context) => {
    const input = researchObjectiveInput.extend({ revision }).safeParse(await context.req.json().catch(() => null));
    const id = Number(context.req.param("id"));
    if (!input.success || !Number.isSafeInteger(id)) return context.json({ error: "invalid_input" }, 400);
    const saved = await updateObjectiveDraft(
      database.pool,
      context.var.projectId,
      context.var.actor.id,
      id,
      input.data.revision,
      { label: normalizeLabel(input.data.label), body: input.data.body },
    );
    if (!saved) return context.json({ error: "draft_changed" }, 409);
    return context.json({ saved: true });
  });

  routes.delete("/:id", async (context) => {
    const id = Number(context.req.param("id"));
    if (!Number.isSafeInteger(id)) return context.json({ error: "invalid_input" }, 400);
    const result = await database.pool.query(
      `delete from objective_draft
        where row_id in (select d.row_id ${ownedDrafts} and d.row_id = $3)`,
      [context.var.projectId, context.var.actor.id, id],
    );
    if (result.rowCount !== 1) return context.json({ error: "draft_not_found" }, 404);
    return context.json({ deleted: true });
  });

  routes.post("/:id/publish", async (context) => {
    const input = z.object({ revision }).strict().safeParse(await context.req.json().catch(() => null));
    const id = Number(context.req.param("id"));
    if (!input.success || !Number.isSafeInteger(id)) return context.json({ error: "invalid_input" }, 400);
    const { projectId, actor } = context.var;
    const client = await database.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query<SavedObjectiveDraft>(
        `select ${columns} ${ownedDrafts} and d.row_id = $3 for update of d`,
        [projectId, actor.id, id],
      );
      const draft = result.rows[0];
      if (!draft || draft.revision !== input.data.revision) {
        await client.query("rollback");
        return context.json({ error: "draft_changed" }, 409);
      }
      const [objective] = await insertResearchObjectives(client, projectId, actor.id, [{
        label: draft.label,
        body: draft.body,
      }]);
      await client.query("delete from objective_draft where row_id = $1", [id]);
      await client.query("commit");
      return context.json({ objective: { ...objective, creator: actor.handle } }, 201);
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      if (error instanceof Error && error.message === "project_not_found") {
        return context.json({ error: error.message }, 404);
      }
      throw error;
    } finally {
      client.release();
    }
  });

  return routes;
}
