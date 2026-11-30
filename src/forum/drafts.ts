import { Hono } from "hono";
import type { PoolClient } from "pg";
import { z } from "zod";

import type { EnqueueAgentTurns } from "../agents/turns.ts";
import { hasExactBrowserOrigin, readBrowserUser, type BrowserUser } from "../auth/browser.ts";
import type { AppDatabase } from "../db.ts";
import { isProjectMember } from "../projects.ts";
import { parseAddress } from "./addresses.ts";
import { publishInputBaseSchema, publishPost } from "./publish.ts";
import { publishThreadBaseSchema, publishThread } from "./threads.ts";

const threadFields = publishThreadBaseSchema.pick({ title: true, body: true, tags: true, subforumId: true });
const replyFields = publishInputBaseSchema.pick({ body: true });
export type PendingForumDraft =
  | (z.infer<typeof threadFields> & { threadId: null; replyTo: null })
  | { threadId: number; replyTo: string | null; body: string; subforumId: null; title: null; tags: string[] };

export type SavedForumDraft = PendingForumDraft & { id: number; revision: number };

export interface DraftSummary {
  id: number;
  revision: number;
  title: string | null;
  replyTo: string | null;
  thread: string | null;
  opening: string;
}

export async function prepareThreadDraft(database: AppDatabase, projectId: number, input: {
  title: string; body: string; tags?: string[]; subforum?: string;
}): Promise<PendingForumDraft> {
  const subforumId = await resolveSubforum(database, projectId, input.subforum);
  const fields = threadFields.parse({ title: input.title, body: input.body, tags: input.tags, subforumId });
  return { ...fields, tags: [...new Set(fields.tags)], threadId: null, replyTo: null };
}

export async function resolveSubforum(database: AppDatabase, projectId: number, name?: string) {
  const result = await database.pool.query<{ id: number }>(
    `select row_id as id from subforum where project_id = $1 and ($2::text is null or lower(name) = lower($2))
     order by created_at, row_id limit 1`, [projectId, name ?? null],
  );
  if (!result.rows[0]) throw new Error("subforum_not_found");
  return result.rows[0].id;
}

export async function resolveReplyTarget(database: AppDatabase, projectId: number, target: string) {
  const address = parseAddress(target);
  if (!address || address.fragment || (address.prefix !== "thread" && address.prefix !== "post")) throw new Error("expected_thread_or_post_address");
  const isPost = address.prefix === "post";
  const result = await database.pool.query<{ id: number }>(isPost
    ? "select thread_id as id from post where project_id = $1 and local_id = $2"
    : "select row_id as id from thread where project_id = $1 and local_id = $2", [projectId, address.localId]);
  if (!result.rows[0]) throw new Error("reply_target_not_found");
  return { threadId: result.rows[0].id, replyTo: isPost ? target : null };
}

export async function prepareReplyDraft(database: AppDatabase, projectId: number, target: string, body: string): Promise<PendingForumDraft> {
  const { threadId, replyTo } = await resolveReplyTarget(database, projectId, target);
  return { ...replyFields.parse({ body }), threadId, replyTo, title: null, tags: [], subforumId: null };
}

export async function saveForumDrafts(client: PoolClient, messageId: number, drafts: PendingForumDraft[]) {
  const saved = [];
  for (const draft of drafts) {
    const result = await client.query<{ id: number; threadId: number | null }>(
      `insert into forum_draft (message_id, thread_id, subforum_id, title, tags, body, reply_to)
       values ($1, $2, $3, $4, $5, $6, $7) returning row_id as id, thread_id as "threadId"`,
      [messageId, draft.threadId, draft.subforumId, draft.title, draft.tags, draft.body, draft.replyTo],
    );
    saved.push(result.rows[0]!);
  }
  return saved;
}

const ownedDrafts = `from forum_draft d join message m on m.row_id = d.message_id
  join conversation c on c.row_id = m.conversation_id where c.project_id = $1 and c.user_id = $2`;
const columns = `d.row_id as id, d.message_id as "messageId", c.row_id as "conversationId", d.thread_id as "threadId", d.subforum_id as "subforumId",
  d.title, d.tags, d.body, d.reply_to as "replyTo", d.revision, m.created_at as "createdAt"`;
const revision = z.number().int().positive();

export async function listConversationDrafts(database: AppDatabase, projectId: number, userId: number, conversationId: number, selectedId?: number) {
  const result = await database.pool.query<DraftSummary>(
    `select d.row_id as id, d.revision, d.title, d.reply_to as "replyTo", left(d.body, 120) as opening,
       (select t.title from thread t where t.row_id = d.thread_id) as thread
     ${ownedDrafts} and (c.row_id = $3 or d.row_id = $4) order by d.row_id`,
    [projectId, userId, conversationId, selectedId ?? null],
  );
  return result.rows;
}

export async function readDraftForRevision(database: AppDatabase, projectId: number, userId: number, summary: DraftSummary) {
  const result = await database.pool.query<SavedForumDraft & { subforum: string | null }>(
    `select ${columns}, (select name from subforum where row_id = d.subforum_id) as subforum
     ${ownedDrafts} and d.row_id = $3 and d.revision = $4`, [projectId, userId, summary.id, summary.revision],
  );
  if (!result.rows[0]) throw new Error("draft_changed");
  return result.rows[0];
}

export async function reviseForumDraft(database: AppDatabase, projectId: number, current: SavedForumDraft, changes: {
  title?: string; body?: string; tags?: string[]; subforum?: string;
}): Promise<SavedForumDraft> {
  if (Object.values(changes).every((value) => value === undefined)) throw new Error("draft_edit_empty");
  if (current.threadId !== null) {
    if (changes.title !== undefined || changes.tags !== undefined || changes.subforum !== undefined) throw new Error("reply_draft_only_has_body");
    return { ...current, ...replyFields.parse({ body: changes.body }) };
  }
  const fields = threadFields.parse({
    body: changes.body ?? current.body,
    title: changes.title ?? current.title,
    tags: changes.tags ?? current.tags,
    subforumId: changes.subforum === undefined ? current.subforumId : await resolveSubforum(database, projectId, changes.subforum),
  });
  return { ...current, ...fields, tags: changes.tags === undefined ? current.tags : [...new Set(fields.tags)] };
}

/** Both the editor and the Scribe can save only the revision they started from. */
export async function updateForumDraft(client: Pick<PoolClient, "query">, projectId: number, userId: number, id: number, expectedRevision: number,
  data: z.infer<typeof threadFields> | z.infer<typeof replyFields>) {
  const thread = "subforumId" in data ? data : null;
  const result = await client.query(
    `update forum_draft set title = $5, tags = $6, body = $7, subforum_id = $8, revision = revision + 1
     where row_id in (select d.row_id ${ownedDrafts} and d.row_id = $3) and revision = $4
     and (thread_id is null) = ($8::bigint is not null)
     and ($8::bigint is null or exists(select 1 from subforum where project_id = $1 and row_id = $8))`,
    [projectId, userId, id, expectedRevision, thread?.title ?? null, thread?.tags ?? [], data.body, thread?.subforumId ?? null],
  );
  return result.rowCount === 1;
}

/** Discard only the member's exact draft revision, so an unseen Scribe or editor update is not erased. */
export async function deleteForumDraft(client: Pick<PoolClient, "query">, projectId: number, userId: number, id: number, expectedRevision: number) {
  const result = await client.query(
    `delete from forum_draft
      where row_id in (select d.row_id ${ownedDrafts} and d.row_id = $3)
        and revision = $4`,
    [projectId, userId, id, expectedRevision],
  );
  return result.rowCount === 1;
}

export function createForumDraftRoutes(database: AppDatabase, enqueueTurns: EnqueueAgentTurns = async () => undefined) {
  const routes = new Hono<{ Variables: { actor: BrowserUser; projectId: number } }>().basePath("/projects/:projectId/drafts");
  routes.use("*", async (context, next) => {
    if (context.req.method !== "GET" && !hasExactBrowserOrigin(context)) return context.json({ error: "invalid_origin" }, 403);
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    const projectId = Number(context.req.param("projectId"));
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "project_not_found" }, 404);
    }
    context.set("actor", actor);
    context.set("projectId", projectId);
    await next();
  });
  routes.get("/", async (context) => {
    const result = await database.pool.query(`select ${columns} ${ownedDrafts} order by d.row_id`, [context.var.projectId, context.var.actor.id]);
    return context.json({ drafts: result.rows });
  });
  routes.patch("/:id", async (context) => {
    const input = z.union([threadFields.extend({ revision }), replyFields.extend({ revision })]).safeParse(await context.req.json().catch(() => null));
    const id = Number(context.req.param("id"));
    if (!input.success || !Number.isSafeInteger(id)) return context.json({ error: "invalid_input" }, 400);
    const data = input.data;
    if (!await updateForumDraft(database.pool, context.var.projectId, context.var.actor.id, id, data.revision, data)) {
      return context.json({ error: "draft_changed" }, 409);
    }
    return context.json({ saved: true });
  });
  routes.delete("/:id", async (context) => {
    const input = z.object({ revision }).strict().safeParse(await context.req.json().catch(() => null));
    const id = Number(context.req.param("id"));
    if (!input.success || !Number.isSafeInteger(id) || id < 1) return context.json({ error: "invalid_input" }, 400);
    if (!await deleteForumDraft(database.pool, context.var.projectId, context.var.actor.id, id, input.data.revision)) {
      return context.json({ error: "draft_changed" }, 409);
    }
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
      const result = await client.query<PendingForumDraft & { revision: number }>(
        `select ${columns} ${ownedDrafts} and d.row_id = $3 for update of d`, [projectId, actor.id, id],
      );
      const draft = result.rows[0];
      if (!draft || draft.revision !== input.data.revision) {
        await client.query("rollback");
        return context.json({ error: "draft_changed" }, 409);
      }
      const post = { body: draft.body, excerpts: [], objects: [] };
      const published = draft.threadId === null
        ? await publishThread(client, {
          projectId, author: actor, agentTurnLimit: actor.kind === "agent" ? 1 : undefined,
          thread: { ...post, title: draft.title, tags: draft.tags, subforumId: draft.subforumId },
        })
        : await publishPost(client, {
          projectId, author: actor, threadId: draft.threadId, post: { ...post, replyTo: draft.replyTo },
        });
      const threadId = "threadId" in published ? published.threadId : draft.threadId;
      await client.query("delete from forum_draft where row_id = $1", [id]);
      await client.query("commit");
      await enqueueTurns(published.turnIds).catch((error) => console.error("Could not enqueue agent turns", error));
      return context.json({ threadId, post: published.post }, 201);
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      if (error instanceof Error && /^(invalid_|unknown_|address_|reply_|thread_|subforum_|project_)/.test(error.message)) {
        return context.json({ error: error.message }, 400);
      }
      throw error;
    } finally {
      client.release();
    }
  });
  return routes;
}
