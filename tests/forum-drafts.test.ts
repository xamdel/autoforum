import assert from "node:assert/strict";
import test from "node:test";

import type { AppDatabase } from "../src/db.ts";
import { prepareReplyDraft, prepareThreadDraft, reviseForumDraft, type SavedForumDraft } from "../src/forum/drafts.ts";

test("a draft addressed to a post keeps the parent and resolves the thread within the project", async () => {
  const database = { pool: { query(sql: string, params: unknown[]) {
    assert.match(sql, /select thread_id as id from post where project_id = \$1 and local_id = \$2/);
    assert.deepEqual(params, [7, 23]);
    return { rows: [{ id: 81 }] };
  } } } as unknown as AppDatabase;
  const draft = await prepareReplyDraft(database, 7, "post:23", " A short reply. ");
  assert.equal(draft.threadId, 81);
  assert.equal(draft.replyTo, "post:23");
  assert.equal(draft.body, "A short reply.");
  await assert.rejects(prepareReplyDraft(database, 7, "claim:23", "A short reply."), /expected_thread_or_post_address/);
});

test("unknown destinations do not silently redirect a draft", async () => {
  const database = { pool: { query: async () => ({ rows: [] }) } } as unknown as AppDatabase;
  await assert.rejects(prepareReplyDraft(database, 7, "thread:23", "A reply."), /reply_target_not_found/);
  await assert.rejects(prepareThreadDraft(database, 7, { subforum: "Elsewhere", title: "Question", body: "Opening." }), /subforum_not_found/);
});

test("a Scribe revision preserves the draft identity, original revision and unrequested fields", async () => {
  const database = {} as AppDatabase;
  const original: SavedForumDraft = {
    id: 17, revision: 4, threadId: null, subforumId: 3, replyTo: null,
    title: "Original title", body: "Longer opening", tags: ["research"],
  };
  const revised = await reviseForumDraft(database, 1, original, { body: " Short opening " });
  assert.deepEqual(revised, { ...original, body: "Short opening" });
  assert.deepEqual(await reviseForumDraft(database, 1, revised, { tags: [] }), { ...revised, tags: [] });
  await assert.rejects(reviseForumDraft(database, 1, original, {}), /draft_edit_empty/);
  await assert.rejects(reviseForumDraft(database, 1, original, { title: "   " }));
});

test("reply revisions preserve the parent post and accept only a body", async () => {
  const database = {} as AppDatabase;
  const reply: SavedForumDraft = {
    id: 8, revision: 2, threadId: 15, replyTo: "post:42", title: null, subforumId: null, tags: [], body: "Old reply",
  };
  assert.deepEqual(await reviseForumDraft(database, 1, reply, { body: "Updated reply" }), { ...reply, body: "Updated reply" });
  await assert.rejects(reviseForumDraft(database, 1, reply, { title: "A title" }), /reply_draft_only_has_body/);
});
