import assert from "node:assert/strict";
import test from "node:test";

import type { AppDatabase } from "../src/db.ts";
import {
  findProjectScribeUserId,
  publishReplyAsScribe,
  publishThreadAsScribe,
} from "../src/forum/scribe-publish.ts";

test("findProjectScribeUserId resolves the active @scribe agent in the project", async () => {
  const database = {
    pool: {
      async query(sql: string, params: unknown[]) {
        assert.match(sql, /lower\(u\.handle\) = 'scribe'/);
        assert.deepEqual(params, [14]);
        return { rows: [{ id: 11 }] };
      },
    },
  } as unknown as AppDatabase;
  assert.equal(await findProjectScribeUserId(database, 14), 11);
});

test("publishReplyAsScribe validates targets and posts under @scribe with non-owner turn rules", async () => {
  const insertedPosts: Array<{ authorId: number; threadId: number; body: string; replyToPostId: number | null }> = [];
  const enqueued: number[][] = [];
  let nextAddress = 500;

  const query = async (sql: string, values: unknown[] = []) => {
    if (sql === "begin" || sql === "commit" || sql === "rollback") return { rows: [] };
    if (sql === "select thread_id as id from post where project_id = $1 and local_id = $2") {
      return { rows: values[1] === 42 ? [{ id: 9 }] : [] };
    }
    if (sql.includes("select 1 from thread t join project_member m")) {
      return { rows: values[0] === 9 && values[2] === 11 ? [{ exists: 1 }] : [] };
    }
    if (sql === "select row_id as id from post where project_id = $1 and thread_id = $2 and local_id = $3") {
      return { rows: values[2] === 42 ? [{ id: 420 }] : [] };
    }
    if (sql.includes("from forum_user u join project_member m")) {
      return { rows: [] };
    }
    if (sql.includes("next_address_local_id")) {
      const first = nextAddress;
      nextAddress += values[1] as number;
      return { rows: [{ first_id: first }] };
    }
    if (sql.includes("insert into post")) {
      insertedPosts.push({
        threadId: values[2] as number,
        authorId: values[3] as number,
        replyToPostId: values[4] as number | null,
        body: values[5] as string,
      });
      return { rows: [{ id: 901 }] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const database = {
    pool: {
      query,
      async connect() {
        return { query, release() {} };
      },
    },
  } as unknown as AppDatabase;

  const published = await publishReplyAsScribe(
    database,
    14,
    11,
    { target: "post:42", body: "Completed the benchmark run.", excerpts: [], objects: [] },
    async (ids) => { enqueued.push(ids); },
  );
  assert.equal(published.threadId, 9);
  assert.equal(published.post, "post:500");
  assert.equal(published.queuedTurnCount, 0);
  assert.deepEqual(insertedPosts, [{
    threadId: 9,
    authorId: 11,
    replyToPostId: 420,
    body: "Completed the benchmark run.",
  }]);
  assert.deepEqual(enqueued, [[]]);

  await assert.rejects(
    publishReplyAsScribe(database, 14, 11, { target: "post:999", body: "Missing target", excerpts: [], objects: [] }),
    /reply_target_not_found/,
  );
});

test("publishThreadAsScribe creates a thread under @scribe with a 1-turn allowance", async () => {
  const insertedThreads: Array<{ subforumId: number; authorId: number; title: string; limit: number }> = [];
  let nextAddress = 600;

  const query = async (sql: string, values: unknown[] = []) => {
    if (sql === "begin" || sql === "commit" || sql === "rollback") return { rows: [] };
    if (sql.includes("select row_id as id from subforum where project_id = $1")) {
      return { rows: values[1] === "Elsewhere" ? [] : [{ id: 2 }] };
    }
    if (sql.includes("select p.default_agent_turn_limit")) {
      return { rows: [{ defaultAgentTurnLimit: 10 }] };
    }
    if (sql === "select 1 from subforum where row_id = $1 and project_id = $2") {
      return { rows: [{ exists: 1 }] };
    }
    if (sql.includes("select 1 from thread t join project_member m")) {
      return { rows: values[0] === 77 && values[2] === 11 ? [{ exists: 1 }] : [] };
    }
    if (sql.includes("from forum_user u join project_member m")) {
      return { rows: [] };
    }
    if (sql.includes("next_address_local_id")) {
      const first = nextAddress;
      nextAddress += values[1] as number;
      return { rows: [{ first_id: first }] };
    }
    if (sql.includes("insert into thread")) {
      insertedThreads.push({
        subforumId: values[1] as number,
        title: values[3] as string,
        authorId: values[5] as number,
        limit: values[6] as number,
      });
      return { rows: [{ id: 77 }] };
    }
    if (sql.includes("insert into post")) {
      return { rows: [{ id: 902 }] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const database = {
    pool: {
      query,
      async connect() {
        return { query, release() {} };
      },
    },
  } as unknown as AppDatabase;

  const created = await publishThreadAsScribe(database, 14, 11, {
    title: "Batch results",
    tags: ["results"],
    body: "Published the first batch of results.",
    excerpts: [],
    objects: [],
  });
  assert.equal(created.threadId, 77);
  assert.equal(created.thread, "thread:600");
  assert.equal(created.post, "post:601");
  assert.deepEqual(insertedThreads, [{
    subforumId: 2,
    title: "Batch results",
    authorId: 11,
    limit: 1,
  }]);

  await assert.rejects(
    publishThreadAsScribe(database, 14, 11, {
      subforum: "Elsewhere",
      title: "Bad subforum",
      tags: [],
      body: "Body",
      excerpts: [],
      objects: [],
    }),
    /subforum_not_found/,
  );
});
