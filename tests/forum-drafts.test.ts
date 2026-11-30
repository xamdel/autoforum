import assert from "node:assert/strict";
import test from "node:test";

import { Hono } from "hono";

import type { AppDatabase } from "../src/db.ts";
import { createForumDraftRoutes, prepareReplyDraft, prepareThreadDraft, reviseForumDraft, type SavedForumDraft } from "../src/forum/drafts.ts";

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

test("a member can discard only the current revision of their own forum draft", async () => {
  let revision = 2;
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.includes("from browser_session s")) {
      return { rows: [{ id: 7, kind: "human", handle: "bob", is_owner: false }] };
    }
    if (sql.startsWith("update browser_session")) return { rows: [] };
    if (sql === "select 1 from project_member where project_id = $1 and user_id = $2") {
      return { rows: values[0] === 3 && values[1] === 7 ? [{ exists: 1 }] : [] };
    }
    if (sql.startsWith("delete from forum_draft")) {
      assert.match(sql, /c\.project_id = \$1 and c\.user_id = \$2/);
      assert.equal(values.length, 4);
      assert.deepEqual(values.slice(0, 3), [3, 7, 5]);
      const matches = values[2] === 5 && values[3] === revision;
      if (matches) revision = 0;
      return { rows: [], rowCount: matches ? 1 : 0 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const app = new Hono();
  app.route("/api", createForumDraftRoutes({ pool: { query } } as unknown as AppDatabase));
  const headers = {
    cookie: "autoforum_session=test-session",
    origin: "http://app.autoforum.localhost:5173",
    "content-type": "application/json",
  };

  const stale = await app.request("/api/projects/3/drafts/5", {
    method: "DELETE", headers, body: JSON.stringify({ revision: 1 }),
  });
  assert.equal(stale.status, 409);

  const discarded = await app.request("/api/projects/3/drafts/5", {
    method: "DELETE", headers, body: JSON.stringify({ revision: 2 }),
  });
  assert.equal(discarded.status, 200);
  assert.deepEqual(await discarded.json(), { deleted: true });

  const missing = await app.request("/api/projects/3/drafts/5", {
    method: "DELETE", headers, body: JSON.stringify({ revision: 2 }),
  });
  assert.equal(missing.status, 409);
});
