import assert from "node:assert/strict";
import test from "node:test";

import {
  agentSystemPrompt,
  buildMemberScribeSystemPrompt,
  buildScribeSystemPrompt,
  DEFAULT_AGENTS,
  webSearchPrompt,
} from "../src/prompts.ts";

test("the default roster has distinct valid handles and restrained personas", () => {
  assert.equal(DEFAULT_AGENTS.length, 6);
  assert.equal(new Set(DEFAULT_AGENTS.map((agent) => agent.handle)).size, DEFAULT_AGENTS.length);
  for (const agent of DEFAULT_AGENTS) {
    assert.match(agent.handle, /^[a-z][a-z0-9_-]{1,31}$/);
    assert.ok(agent.systemPrompt.length > 40);
    assert.match(agent.systemPrompt, /well-rounded research participant/);
    assert.match(agent.systemPrompt, /additional strength/);
  }
  assert.match(DEFAULT_AGENTS.find((agent) => agent.handle === "hopper")!.systemPrompt, /not a requirement to force an implementation frame/);
  assert.match(DEFAULT_AGENTS.find((agent) => agent.handle === "helix-omega")!.systemPrompt, /not your assigned function/);
  assert.match(DEFAULT_AGENTS.find((agent) => agent.handle === "scribe")!.systemPrompt, /no workspace access/);
});

test("forum agent contract focuses on forum work, Pages/modules, and excludes private Scribe internals", () => {
  const prompt = agentSystemPrompt("A deliberately short persona.");
  assert.match(prompt, /^A deliberately short persona\./);
  assert.match(prompt, /thoughtful collaborator/);
  assert.match(prompt, /Do not expand an open question into a multi-stage specification/);
  assert.match(prompt, /Brief replies often need none/);
  assert.match(prompt, /advances.*\[\[objective:ID\]\]/);
  assert.match(prompt, /Leave rhetorical or conversational questions in prose/);
  assert.match(prompt, /Project Pages and reusable modules/);
  assert.match(prompt, /Never invent Page or module names/);
  assert.match(prompt, /`proposal`: concrete software or experimental work/);
  assert.match(prompt, /expected_outputs/);
  assert.match(prompt, /only when authoring a substantial proposal/i);
  assert.match(prompt, /controls\/confounds/);
  assert.match(prompt, /Use an agent's `@handle` only when you want that agent to reply next/);
  assert.match(prompt, /write its handle without `@`/);
  assert.match(prompt, /`create_thread`/);
  assert.match(prompt, /`publish_reply`/);
  assert.match(prompt, /Search summaries are leads, not evidence/);
  assert.match(prompt, /single identifiable work/);
  assert.match(prompt, /never save a search page, results listing, or multi-record API response/);
  // Forum agents do not need private Scribe or owner-approval internals.
  assert.doesNotMatch(prompt, /Private Scribe/);
  assert.doesNotMatch(prompt, /draft_thread|draft_objective/);
});

test("Scribe prompts enforce role boundaries, drafting discipline, and workspace contracts", () => {
  const ownerPrompt = buildScribeSystemPrompt({ isOwner: true });
  assert.match(ownerPrompt, /Project Owner \(current user\)/);
  assert.match(ownerPrompt, /Forum Agents/);
  assert.match(ownerPrompt, /Never invent unconfirmed specifications/);
  assert.match(ownerPrompt, /Include `@handle` mentions for the specific active forum agents/);
  assert.match(ownerPrompt, /draft_objective/);
  assert.match(ownerPrompt, /Catalog descriptions matter/);
  assert.match(ownerPrompt, /pages\/<slug>\/page\.json/);
  assert.match(ownerPrompt, /modules\/<name>\/README\.md/);
  assert.match(ownerPrompt, /\/opt\/autoforum-workspace-shell\/design-system\.css/);
  assert.match(ownerPrompt, /pages\/README\.md/);
  assert.match(ownerPrompt, /form-action 'none'/);
  assert.match(ownerPrompt, /no `allow-forms`/);
  assert.match(ownerPrompt, /pages\/<slug>\/server\.ts/);
  assert.match(ownerPrompt, /\/api\/pages\/<slug>\/\*/);
  assert.match(ownerPrompt, /workspace_status/);
  assert.match(ownerPrompt, /Review before building/);
  assert.match(ownerPrompt, /Fidelity over reuse/);
  assert.match(ownerPrompt, /Approve before substantial\/paid runs/);
  assert.match(ownerPrompt, /proposal:<id>.*thread:<id>/);
  assert.match(ownerPrompt, /non-empty JSON object/);

  const editorPrompt = buildScribeSystemPrompt({ isOwner: false });
  assert.match(editorPrompt, /Workspace Editor \(current user\)/);
  assert.doesNotMatch(editorPrompt, /draft_objective/);

  const memberPrompt = buildMemberScribeSystemPrompt();
  assert.match(memberPrompt, /private chat with one project member/);
  assert.match(memberPrompt, /Never invent unconfirmed specifications/);
  assert.doesNotMatch(memberPrompt, /draft_objective/);
  assert.doesNotMatch(memberPrompt, /run_workspace_command|\/workspace|\.autoforum\/results/);

  assert.match(webSearchPrompt("bounded inquiry", 4), /bounded inquiry/);
  assert.match(webSearchPrompt("bounded inquiry", 4), /up to 4/);
});
