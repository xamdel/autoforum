import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { publishResult } from "../sandbox/results.mjs";
import type { AppDatabase } from "../src/db.ts";
import { addressExists, formatAddress, previewAddress } from "../src/forum/addresses.ts";
import { deriveResultCodeRefs, parseResultEnvelope, resultEnvelopeSchema, storeResultEnvelope } from "../src/forum/results.ts";
import { inspectScopedWorkspaceCode } from "../src/sandbox/filesystem.ts";

test("result envelopes have one target and bounded addressable output keys", () => {
  assert.deepEqual(resultEnvelopeSchema.parse({
    target: "proposal:12",
    outputs: { temperature_over_time: [18.2, 18.7], nitrogen_uptake: 4.3 },
  }), {
    target: "proposal:12",
    outputs: { temperature_over_time: [18.2, 18.7], nitrogen_uptake: 4.3 },
  });
  assert.equal(resultEnvelopeSchema.safeParse({ target: "post:12", outputs: { value: 1 } }).success, false);
  assert.equal(resultEnvelopeSchema.safeParse({ target: "thread:2", outputs: {} }).success, false);
  assert.equal(resultEnvelopeSchema.safeParse({ target: "thread:2", outputs: { "Not addressable": 1 } }).success, false);
  assert.equal(resultEnvelopeSchema.safeParse({ target: "thread:2", outputs: { value: 1 }, extra: true }).success, false);
  assert.throws(
    () => parseResultEnvelope({ target: "thread:2", outputs: [{ path: "output.csv" }] }),
    /outputs must be a JSON object with named, addressable keys/,
  );
});

test("storing an envelope resolves its target and allocates an immutable result address", async () => {
  const queries: Array<{ sql: string; parameters?: unknown[] }> = [];
  const client = {
    async query(sql: string, parameters?: unknown[]) {
      queries.push({ sql, parameters });
      if (sql.includes("from result where project_id") && sql.includes("submission_id")) return { rows: [] };
      if (sql.includes('from thread where project_id')) return { rows: [{ threadId: 31 }] };
      if (sql.includes("update project")) return { rows: [{ first_id: 44 }] };
      return { rows: [] };
    },
    release() {},
  };
  const database = { pool: { async connect() { return client; } } } as unknown as AppDatabase;
  const envelope = resultEnvelopeSchema.parse({ target: "thread:7", outputs: { score: 0.91 } });
  const revision = "a".repeat(40);

  assert.equal(await storeResultEnvelope(database, 3, "trial_17", envelope, revision), "result:44");
  const inserted = queries.find((query) => query.sql.includes("insert into result"));
  assert.deepEqual(inserted?.parameters, [3, 44, "trial_17", 31, null, { score: 0.91 }, revision, []]);
  assert.match(inserted?.sql ?? "", /workspace_revision/);
  assert.match(inserted?.sql ?? "", /code_refs/);
  assert.equal(queries.at(-1)?.sql, "commit");
});

test("result outputs resolve as address fragments", async () => {
  const client = {
    async query(sql: string) {
      if (sql.includes("outputs ? $3")) return { rows: [{ ok: 1 }] };
      if (sql.includes('d.local_id as "proposalLocalId"')) {
        return { rows: [{ outputs: { score: 0.91 }, proposalLocalId: 12, threadLocalId: 4 }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  assert.equal(await addressExists(client as never, 3, "result:44#score"), true);
  assert.deepEqual(await previewAddress(client as never, 3, "result:44#score"), {
    address: "result:44#score",
    kind: "result",
    heading: "score from result:44",
    content: "0.91",
    truncated: false,
  });
  assert.throws(() => formatAddress("result", 44, "Not valid"), /invalid_fragment/);
});

test("proposal previews expose the output names that result code must publish", async () => {
  const client = {
    async query(sql: string) {
      assert.match(sql, /expected_outputs as "expectedOutputs"/);
      return { rows: [{
        label: "A small test",
        body: "Run the comparison.",
        expectedOutputs: { score: "number", interactive_demo: "HTML page" },
        relationType: null,
        subjects: null,
        objects: null,
      }] };
    },
  };
  const preview = await previewAddress(client as never, 3, "proposal:12");
  assert.equal(preview?.heading, "A small test");
  assert.match(preview?.content ?? "", /Expected result outputs/);
  assert.match(preview?.content ?? "", /"score": "number"/);
  assert.match(preview?.content ?? "", /"interactive_demo": "HTML page"/);
});

test("sandbox publishResult writes a valid atomic envelope and deriveResultCodeRefs expands Page modules", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "autoforum-results-helper-"));
  try {
    const receipt = await publishResult({
      target: "thread:12",
      outputs: { summary: { accepted: 5 }, viewer: { page: "/blind-rating" } },
      pages: ["blind-rating"],
      modules: ["extra-helper"],
      id: "batch_01",
      workspaceRoot: tempDir,
    });
    assert.equal(receipt.submissionId, "batch_01");
    assert.equal(receipt.path, ".autoforum/results/batch_01.json");
    const raw = JSON.parse(await readFile(path.join(tempDir, ".autoforum", "results", "batch_01.json"), "utf8"));
    const parsed = parseResultEnvelope(raw);
    const codeRefs = deriveResultCodeRefs(parsed, {
      pages: [{ name: "blind-rating", description: "Judging", modules: ["workflow-nodes"] }],
      modules: [{ name: "workflow-nodes", description: "Graph" }],
    });
    assert.deepEqual(codeRefs, ["page:blind-rating", "module:extra-helper", "module:workflow-nodes"]);
    await assert.rejects(
      publishResult({ target: "post:5" as never, outputs: { a: 1 }, workspaceRoot: tempDir }),
      /invalid_result_target/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("inspectScopedWorkspaceCode lists and reads scoped Page/module files and handles asleep sandboxes", async () => {
  const project = { projectId: 3, publicId: "00000000-0000-0000-0000-000000000003" };
  const listed = await inspectScopedWorkspaceCode(project, { ref: "module:workflow-nodes" }, {
    async listDirectory(_p, dir) {
      assert.equal(dir, "modules/workflow-nodes");
      return [
        { path: "modules/workflow-nodes/index.ts", name: "index.ts", kind: "regular", size: 42, mtimeMs: 1 },
        { path: "modules/workflow-nodes/node_modules", name: "node_modules", kind: "directory", size: null, mtimeMs: 1 },
      ];
    },
  });
  assert.deepEqual(listed, {
    status: "ok",
    ref: "module:workflow-nodes",
    files: [{ path: "index.ts", size: 42 }],
  });

  const read = await inspectScopedWorkspaceCode(project, { ref: "page:blind-rating", file: "server.ts" }, {
    async readFile(_p, target) {
      assert.equal(target, "pages/blind-rating/server.ts");
      return { path: target, size: 12, sha256: "a".repeat(64), bytes: Buffer.from("export {};\n", "utf8") };
    },
  });
  assert.deepEqual(read, {
    status: "ok",
    ref: "page:blind-rating",
    file: "server.ts",
    size: 12,
    content: "export {};\n",
  });

  await assert.rejects(
    inspectScopedWorkspaceCode(project, { ref: "page:blind-rating", file: "../../.env" }),
    /invalid_path/,
  );

  const asleep = await inspectScopedWorkspaceCode(project, { ref: "page:blind-rating" }, {
    async listDirectory() {
      throw new Error("sandbox_not_running");
    },
  });
  assert.equal(asleep.status, "workspace_asleep");
  assert.match(asleep.message, /currently asleep/);
});
