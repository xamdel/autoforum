import assert from "node:assert/strict";
import test from "node:test";

import { describeScribeToolActivity, reconcileScribeConversations } from "../src/chat.ts";
import type { AppDatabase } from "../src/db.ts";
import { renderScribeHistory, renderScribeProjectContext, renderWorkspaceCatalog, scribeSystemPrompt } from "../src/scribe.ts";

test("Scribe history preserves roles and the latest bounded conversation suffix", () => {
  const history = Array.from({ length: 45 }, (_, index) => ({
    role: index % 2 ? "assistant" as const : "user" as const,
    body: `message-${index}`,
  }));
  const rendered = renderScribeHistory(history);

  assert.doesNotMatch(rendered, /message-0(?:\D|$)/);
  assert.match(rendered, /## User\n\nmessage-44/);
  assert.match(rendered, /## Scribe\n\nmessage-43/);
});

test("Scribe history truncates a single oversized message", () => {
  const rendered = renderScribeHistory([{ role: "user", body: "x".repeat(25_000) }]);
  assert.match(rendered, /\[message truncated\]$/);
  assert.ok(rendered.length < 21_000);
});

test("the injected workspace catalog contains bounded architectural entries rather than a file tree", () => {
  const rendered = renderWorkspaceCatalog({
    pages: [{ name: "workflow-lab", description: "Edits and runs project workflow graphs." }],
    modules: [{ name: "geometry", description: null }],
  });
  assert.match(rendered, /workflow-lab .* Edits and runs project workflow graphs/);
  assert.match(rendered, /geometry .* description missing/);
  assert.match(rendered, /## Pages/);
  assert.match(rendered, /## Reusable modules/);
  assert.doesNotMatch(rendered, /node_modules/);
  assert.match(renderWorkspaceCatalog(null), /Do not assume that the workspace is empty/);
  const readOnly = renderWorkspaceCatalog({ pages: [], modules: [] }, { readOnly: true });
  assert.match(readOnly, /cannot inspect or edit workspace files/);
  assert.doesNotMatch(readOnly, /Read relevant source/);
});

test("the Scribe has sandbox tools without treating the sandbox as host access", () => {
  const prompt = scribeSystemPrompt();
  assert.match(prompt, /persistent `\/workspace`/);
  assert.match(prompt, /run_workspace_command/);
  assert.match(prompt, /only when the request calls for workspace work/);
  assert.match(prompt, /Drafting, rewriting, or summarizing is a writing task/);
  assert.match(prompt, /Tools are optional/);
  assert.match(prompt, /only when outside research is called for/);
  assert.match(prompt, /normal development environment/);
  assert.match(prompt, /one persistent, evolving project/);
  assert.match(prompt, /pages\/<slug>\/.*modules\/<capability>\//s);
  assert.match(prompt, /Fidelity over reuse/);
  assert.match(prompt, /Never alter the agreed mechanism, procedure, variables, controls/);
  assert.match(prompt, /named by function/);
  assert.match(prompt, /controls\/confounds/);
  assert.match(prompt, /wait for explicit approval/);
  assert.match(prompt, /`web_search`/);
  assert.match(prompt, /`read_web`/);
  assert.match(prompt, /Search summaries are leads, not evidence/);
  assert.match(prompt, /cached transiently and does not add it to the Library/);
  assert.match(prompt, /single identifiable work/);
  assert.match(prompt, /never a search page, results listing, or multi-record API response/);
  assert.match(prompt, /prepares Pages on demand/);
  assert.match(prompt, /no host access/);
  assert.match(prompt, /committed in Git/);
  assert.match(prompt, /never.*visit a sandbox localhost address/i);
  assert.match(prompt, /type="button"` with `onClick`/);
  assert.match(prompt, /Browser storage is ephemeral/);
  assert.match(prompt, /call `workspace_status`/);
  assert.match(prompt, /pages\/<slug>\/server\.ts/);
  assert.match(prompt, /\/api\/pages\/<slug>\/\*/);
  assert.match(prompt, /never an array/);
  assert.match(prompt, /expected output names as keys/);
  assert.match(prompt, /generic file manifest/);
});

test("a member Scribe is a private research assistant without workspace authority", () => {
  const prompt = scribeSystemPrompt(false);
  assert.match(prompt, /private chat with one project member/);
  assert.match(prompt, /web_search/);
  assert.match(prompt, /Drafting, rewriting, or summarizing is a writing task/);
  assert.match(prompt, /Tools are optional/);
  assert.match(prompt, /single identifiable work/);
  assert.match(prompt, /or access the project workspace or sandbox/);
  assert.doesNotMatch(prompt, /run_workspace_command/);
  assert.doesNotMatch(prompt, /\/workspace/);
  assert.doesNotMatch(prompt, /draft_objective/);
});

test("Scribe project context renders role authority, active agents, subforums, and objective status", () => {
  const ownerEmpty = renderScribeProjectContext({
    userRole: "owner",
    objectives: [],
    agents: [{ handle: "holmes", summary: "Careful evidential reasoning." }],
    subforums: [{ name: "General", description: "Main discussion" }],
  });
  assert.match(ownerEmpty, /Project Owner/);
  assert.match(ownerEmpty, /@holmes — Careful evidential reasoning\./);
  assert.match(ownerEmpty, /General \(Main discussion\)/);
  assert.match(ownerEmpty, /draft_objective/);

  const editorWithObjectives = renderScribeProjectContext({
    userRole: "workspace_editor",
    objectives: [{ localId: 4, label: "Low-poly props", body: "Find the cheapest repeatable prop pipeline." }],
    agents: [],
    subforums: [{ name: "General", description: "" }],
  });
  assert.match(editorWithObjectives, /Workspace Editor/);
  assert.match(editorWithObjectives, /\[\[objective:4\]\] \*\*Low-poly props\*\*/);
  assert.doesNotMatch(editorWithObjectives, /draft_objective/);
});

test("live Scribe activity describes tool calls without exposing file contents or shell scripts", () => {
  assert.equal(describeScribeToolActivity({
    phase: "start",
    callId: "write-1",
    toolName: "write_workspace_file",
    input: { path: "pilot/run.py", content: "SECRET_FILE_CONTENT" },
  }), "Writing pilot/run.py…");
  assert.equal(describeScribeToolActivity({
    phase: "start",
    callId: "command-1",
    toolName: "run_workspace_command",
    input: { argv: ["sh", "-lc", "curl -H 'Authorization: SECRET' https://example.test"] },
  }), "Running a workspace command…");
  assert.equal(describeScribeToolActivity({
    phase: "start",
    callId: "status-1",
    toolName: "workspace_status",
    input: {},
  }), "Checking the workspace build…");
  assert.equal(describeScribeToolActivity({
    phase: "start",
    callId: "save-1",
    toolName: "save_source",
    input: { url: "https://example.test/private-query" },
  }), "Saving a source from “https://example.test/private-query”…");
  assert.equal(describeScribeToolActivity({
    phase: "start",
    callId: "obj-1",
    toolName: "draft_objective",
    input: { body: "Find cheap props." },
  }), "Drafting a research objective…");
});

test("startup releases Scribe conversations interrupted by the previous process", async () => {
  let statement = "";
  const database = {
    pool: {
      async query(sql: string) {
        statement = sql;
        return { rowCount: 2 };
      },
    },
  } as unknown as AppDatabase;

  assert.equal(await reconcileScribeConversations(database), 2);
  assert.match(statement, /set status = 'idle'/);
  assert.match(statement, /where status = 'running'/);
});
