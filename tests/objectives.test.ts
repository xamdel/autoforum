import assert from "node:assert/strict";
import test from "node:test";

import { Hono } from "hono";

import type { AppDatabase } from "../src/db.ts";
import { createProjectRoutes } from "../src/projects.ts";

const sessionHeaders = { cookie: "autoforum_session=objective-test" };
const writeHeaders = {
  ...sessionHeaders,
  origin: "http://app.autoforum.localhost:5173",
  "content-type": "application/json",
};

test("project members can list addressable research objectives", async () => {
  const database = {
    pool: {
      async query(sql: string) {
        if (sql.includes("from browser_session s")) return { rows: [{ id: 2, kind: "human", handle: "alice", is_owner: false }] };
        if (sql.startsWith("update browser_session")) return { rows: [] };
        if (sql.startsWith("select 1 from project_member")) return { rows: [{}] };
        if (sql.includes("from research_objective objective")) return { rows: [{ id: 8, localId: 12, label: "Primary aim", body: "Find the most reliable approach.", creator: "bob", createdAt: new Date(1) }] };
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
  } as unknown as AppDatabase;
  const app = new Hono().route("/api/projects", createProjectRoutes(database));
  const response = await app.request("/api/projects/7/objectives", { headers: sessionHeaders });
  assert.equal(response.status, 200);
  const body = await response.json() as { objectives: Array<{ address: string; label: string }> };
  assert.equal(body.objectives[0]?.address, "objective:12");
  assert.equal(body.objectives[0]?.label, "Primary aim");
});

test("the owner can add an objective without manufacturing a forum post", async () => {
  const inserted: unknown[][] = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      if (sql === "begin" || sql === "commit" || sql === "rollback") return { rows: [] };
      if (sql.startsWith("update project")) return { rows: [{ first_id: 21 }] };
      if (sql.includes("insert into research_objective")) {
        inserted.push(values);
        return { rows: [{ id: 9, localId: 21, label: values[2], body: values[3], createdAt: new Date(2) }] };
      }
      throw new Error(`Unexpected client query: ${sql}`);
    },
    release() {},
  };
  const database = {
    pool: {
      async query(sql: string) {
        if (sql.includes("from browser_session s")) return { rows: [{ id: 1, kind: "human", handle: "bob", is_owner: true }] };
        if (sql.startsWith("update browser_session")) return { rows: [] };
        throw new Error(`Unexpected pool query: ${sql}`);
      },
      async connect() { return client; },
    },
  } as unknown as AppDatabase;
  const app = new Hono().route("/api/projects", createProjectRoutes(database));
  const response = await app.request("/api/projects/7/objectives", {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify({ label: "Primary aim", body: "Find the most reliable approach." }),
  });
  assert.equal(response.status, 201);
  const body = await response.json() as { objective: { address: string; creator: string } };
  assert.deepEqual(inserted, [[7, 21, "Primary aim", "Find the most reliable approach.", 1]]);
  assert.equal(body.objective.address, "objective:21");
  assert.equal(body.objective.creator, "bob");
});

test("new project creation stores its initial objectives in the same transaction", async () => {
  const inserted: unknown[][] = [];
  const bootstrapClient = {
    async query(sql: string) {
      if (sql === "begin" || sql === "commit" || sql === "rollback" || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (sql.includes("from forum_user where lower(handle)")) return { rows: [{ kind: "agent", disabledAt: null }] };
      throw new Error(`Unexpected bootstrap query: ${sql}`);
    },
    release() {},
  };
  const projectClient = {
    async query(sql: string, values: unknown[] = []) {
      if (sql === "begin" || sql === "commit" || sql === "rollback") return { rows: [] };
      if (sql.includes("insert into project (name)")) return { rows: [{ id: 7, publicId: "project-id", name: values[0], defaultAgentTurnLimit: 10, agentTurnLimit: 100, agentTurnCount: 0, scribeProvider: null, scribeModel: null, scribeThinkingLevel: "off", createdAt: new Date(3) }] };
      if (sql.startsWith("insert into project_member (project_id, user_id) values")) return { rows: [] };
      if (sql.startsWith("insert into subforum")) return { rows: [] };
      if (sql.startsWith("update project")) return { rows: [{ first_id: 1 }] };
      if (sql.includes("insert into research_objective")) {
        inserted.push(values);
        return { rows: [{ id: 10, localId: values[1], label: values[2], body: values[3], createdAt: new Date(3) }] };
      }
      if (sql.includes("select $1, row_id from forum_user")) return { rows: [] };
      throw new Error(`Unexpected project query: ${sql}`);
    },
    release() {},
  };
  let connections = 0;
  const database = {
    pool: {
      async query(sql: string) {
        if (sql.includes("from browser_session s")) return { rows: [{ id: 1, kind: "human", handle: "bob", is_owner: true }] };
        if (sql.startsWith("update browser_session")) return { rows: [] };
        throw new Error(`Unexpected pool query: ${sql}`);
      },
      async connect() { return connections++ === 0 ? bootstrapClient : projectClient; },
    },
  } as unknown as AppDatabase;
  const app = new Hono().route("/api/projects", createProjectRoutes(database));
  const response = await app.request("/api/projects", {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify({ name: "New research", objectives: [{ label: "Aim", body: "Answer the central question." }] }),
  });
  assert.equal(response.status, 201);
  assert.deepEqual(inserted, [[7, 1, "Aim", "Answer the central question.", 1]]);
});
