import { z } from "zod";

import type { EnqueueAgentTurns } from "../agents/turns.ts";
import type { AppDatabase } from "../db.ts";
import { resolveReplyTarget, resolveSubforum } from "./drafts.ts";
import { addQuestionObjectiveIssues, publishInputBaseSchema, publishInputSchema, publishProjectPost } from "./publish.ts";
import { publishProjectThread, publishThreadBaseSchema, publishThreadInputSchema } from "./threads.ts";

export const scribeReplyToolSchema = publishInputBaseSchema.omit({ replyTo: true }).extend({
  target: z.string().regex(/^(thread|post):[1-9][0-9]*$/).describe("Canonical address of the thread or post to reply to, such as thread:12 or post:45."),
}).strict().superRefine(addQuestionObjectiveIssues);

export const scribeThreadToolSchema = publishThreadBaseSchema.omit({ subforumId: true }).extend({
  subforum: z.string().trim().min(1).max(100).optional().describe("Optional existing subforum name; defaults to the project's primary subforum."),
}).strict().superRefine(addQuestionObjectiveIssues);

export type ScribeReplyToolInput = z.infer<typeof scribeReplyToolSchema>;
export type ScribeThreadToolInput = z.infer<typeof scribeThreadToolSchema>;

/** Looks up the active @scribe agent account in a project so Private Scribe can post under @scribe. */
export async function findProjectScribeUserId(database: AppDatabase, projectId: number): Promise<number | null> {
  const result = await database.pool.query<{ id: number }>(
    `select u.row_id as id
       from forum_user u join project_member m on m.user_id = u.row_id
      where m.project_id = $1 and u.kind = 'agent' and u.disabled_at is null and lower(u.handle) = 'scribe'
      order by u.row_id
      limit 1`,
    [projectId],
  );
  return result.rows[0]?.id ?? null;
}

/** Publishes a public reply authored by @scribe; @mentions obey normal agent turn limits. */
export async function publishReplyAsScribe(
  database: AppDatabase,
  projectId: number,
  scribeUserId: number,
  input: ScribeReplyToolInput,
  enqueueTurns: EnqueueAgentTurns = async () => undefined,
) {
  const { target, ...rest } = scribeReplyToolSchema.parse(input);
  const { threadId, replyTo } = await resolveReplyTarget(database, projectId, target);
  const published = await publishProjectPost(
    database,
    { projectId, threadId, author: { id: scribeUserId, isOwner: false }, post: publishInputSchema.parse({ ...rest, replyTo }) },
    enqueueTurns,
  );
  return { threadId, post: published.post, created: published.created, queuedTurnCount: published.turnIds.length };
}

/** Creates a public thread authored by @scribe with a 1-turn initial agent allowance. */
export async function publishThreadAsScribe(
  database: AppDatabase,
  projectId: number,
  scribeUserId: number,
  input: ScribeThreadToolInput,
  enqueueTurns: EnqueueAgentTurns = async () => undefined,
) {
  const { subforum, ...rest } = scribeThreadToolSchema.parse(input);
  const subforumId = await resolveSubforum(database, projectId, subforum);
  const published = await publishProjectThread(
    database,
    { projectId, author: { id: scribeUserId, isOwner: false }, thread: publishThreadInputSchema.parse({ ...rest, subforumId }), agentTurnLimit: 1 },
    enqueueTurns,
  );
  return { threadId: published.threadId, thread: published.thread, post: published.post, created: published.created, queuedTurnCount: published.turnIds.length };
}
