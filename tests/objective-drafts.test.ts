import assert from "node:assert/strict";
import test from "node:test";

import { Hono } from "hono";

import type { AppDatabase } from "../src/db.ts";
import {
  createObjectiveDraftRoutes,
  prepareObjectiveDraft,
  reviseObjectiveDraft,
  type SavedObjectiveDraft,
} from "../src/forum/objective-drafts.ts";
import {
  cacheWorkspaceCatalog,
  readCachedWorkspaceCatalog,
  type WorkspaceCatalog,
} from "../src/sandbox/filesystem.ts";

function fixture() {
  let owner = true;
  const rows = new Map<number, SavedObjectiveDraft & { messageId: number; conversationId: number; createdAt: Date }>([
    [5, {
      id: 5,
      messageId: 19,
      conversationId: 2,
      label: "Low-poly props",
      body: "Find the cheapest repeatable way to make usable low-poly game props.",
      revision: 1,
      createdAt: new Date(1),
    }],
  ]);
  const insertedObjectives: Array<{ localId: number; label: string | null; body: string }> = [];
  let nextLocalId = 41;

  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.includes("from browser_session s")) {
      return { rows: [{ id: 7, kind: "human", handle: "bob", is_owner: owner }] };
    }
    if (sql.startsWith("update browser_session")) return { rows: [] };
    if (sql === "select 1 from project_member where project_id = $1 and user_id = $2") {
      return { rows: values[0] === 3 && values[1] === 7 ? [{ exists: 1 }] : [] };
    }
    if (sql === "begin" || sql === "commit" || sql === "rollback") return { rows: [] };
    if (sql.includes("from objective_draft d") && sql.includes("for update of d")) {
      const found = rows.get(values[2] as number);
      return { rows: found ? [found] : [] };
    }
    if (sql.includes("from objective_draft d") && sql.includes("order by d.row_id")) {
      return { rows: [...rows.values()] };
    }
    if (sql.startsWith("update objective_draft set")) {
      const id = values[2] as number;
      const expectedRev = values[3] as number;
      const found = rows.get(id);
      if (!found || found.revision !== expectedRev) return { rows: [], rowCount: 0 };
      found.label = values[4] as string | null;
      found.body = values[5] as string;
      found.revision += 1;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("delete from objective_draft where row_id = $1")) {
      const existed = rows.delete(values[0] as number);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    if (sql.startsWith("delete from objective_draft")) {
      const existed = rows.delete(values[2] as number);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    if (sql.includes("next_address_local_id")) {
      const allocated = nextLocalId;
      nextLocalId += values[1] as number;
      return { rows: [{ first_id: allocated }] };
    }
    if (sql.includes("insert into research_objective")) {
      const created = {
        id: 100 + insertedObjectives.length,
        localId: values[1] as number,
        label: values[2] as string | null,
        body: values[3] as string,
        createdAt: new Date(2),
      };
      insertedObjectives.push({ localId: created.localId, label: created.label, body: created.body });
      return { rows: [created] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const pool = {
    query,
    async connect() {
      return { query, release() {} };
    },
  };
  const app = new Hono();
  app.route("/api", createObjectiveDraftRoutes({ pool } as unknown as AppDatabase));
  return { app, rows, insertedObjectives, setOwner(value: boolean) { owner = value; } };
}

const headers = {
  cookie: "autoforum_session=test-session",
  origin: "http://app.autoforum.localhost:5173",
  "content-type": "application/json",
};

test("objective draft preparation and revision normalize labels and reject empty edits", () => {
  const prepared = prepareObjectiveDraft({ label: "  Fast props  ", body: "  Generate usable assets.  " });
  assert.deepEqual(prepared, { label: "Fast props", body: "Generate usable assets." });

  const saved: SavedObjectiveDraft = { id: 2, revision: 3, ...prepared };
  assert.deepEqual(reviseObjectiveDraft(saved, { label: "   " }), { ...saved, label: null });
  assert.deepEqual(reviseObjectiveDraft(saved, { body: "Updated body" }), { ...saved, body: "Updated body" });
  assert.throws(() => reviseObjectiveDraft(saved, {}), /draft_edit_empty/);
  assert.throws(() => reviseObjectiveDraft(saved, { body: "   " }));
});

test("only the project owner can list, edit, discard, or publish objective drafts", async () => {
  const testApp = fixture();
  testApp.setOwner(false);
  assert.equal((await testApp.app.request("/api/projects/3/objective-drafts", { headers })).status, 403);
  assert.equal((await testApp.app.request("/api/projects/3/objective-drafts/5/publish", {
    method: "POST",
    headers,
    body: JSON.stringify({ revision: 1 }),
  })).status, 403);

  testApp.setOwner(true);
  const listed = await testApp.app.request("/api/projects/3/objective-drafts", { headers });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json() as { drafts: unknown[] }).drafts.length, 1);

  const edited = await testApp.app.request("/api/projects/3/objective-drafts/5", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ label: "Cheap low-poly props", body: "Updated aim", revision: 1 }),
  });
  assert.equal(edited.status, 200);

  const stalePublish = await testApp.app.request("/api/projects/3/objective-drafts/5/publish", {
    method: "POST",
    headers,
    body: JSON.stringify({ revision: 1 }),
  });
  assert.equal(stalePublish.status, 409);

  const published = await testApp.app.request("/api/projects/3/objective-drafts/5/publish", {
    method: "POST",
    headers,
    body: JSON.stringify({ revision: 2 }),
  });
  assert.equal(published.status, 201);
  const body = await published.json() as { objective: { address: string; label: string; body: string; creator: string } };
  assert.equal(body.objective.address, "objective:41");
  assert.equal(body.objective.label, "Cheap low-poly props");
  assert.equal(body.objective.body, "Updated aim");
  assert.equal(body.objective.creator, "bob");
  assert.equal(testApp.rows.size, 0);

  testApp.rows.set(6, {
    id: 6,
    messageId: 20,
    conversationId: 2,
    label: null,
    body: "Temporary objective draft",
    revision: 1,
    createdAt: new Date(3),
  });
  const deleted = await testApp.app.request("/api/projects/3/objective-drafts/6", { method: "DELETE", headers });
  assert.equal(deleted.status, 200);
  assert.equal(testApp.rows.size, 0);
});

test("cached workspace catalog round-trips through project.settings safely", async () => {
  let stored: unknown = null;
  const database = {
    pool: {
      async query(sql: string, values: unknown[]) {
        if (sql.startsWith("update project")) {
          stored = JSON.parse(values[1] as string);
          return { rows: [] };
        }
        if (sql.includes("settings -> 'workspaceCatalog'")) {
          return { rows: [{ catalog: stored }] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
  } as unknown as AppDatabase;

  assert.equal(await readCachedWorkspaceCatalog(database, 14), null);
  const catalog: WorkspaceCatalog = {
    pages: [{ name: "blind-rating", description: "Anonymous 3D prop rating." }],
    modules: [{ name: "workflow-nodes", description: null }],
  };
  await cacheWorkspaceCatalog(database, 14, catalog);
  assert.deepEqual(await readCachedWorkspaceCatalog(database, 14), catalog);
});
