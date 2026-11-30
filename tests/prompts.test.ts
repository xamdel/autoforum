import assert from "node:assert/strict";
import test from "node:test";

import {
  agentSystemPrompt,
  buildMemberScribeSystemPrompt,
  buildScribeSystemPrompt,
  DEFAULT_AGENTS,
  webSearchPrompt,
} from "../src/prompts.ts";
import { readWorkspaceGuide } from "../src/guides/index.ts";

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
  assert.match(prompt, /What and why/);
  assert.match(prompt, /primary unit of inquiry/);
  assert.match(prompt, /prefer posing a `question` over jumping to an unsupported `claim`/);
  assert.match(prompt, /advances.*\[\[objective:ID\]\]/);
  assert.match(prompt, /Leave clarifying questions for a person, rhetorical prompts/);
  assert.doesNotMatch(prompt, /`implements`/);
  assert.match(prompt, /Project Pages and reusable modules/);
  assert.match(prompt, /inspect_code\(ref, file\?\)/);
  assert.match(prompt, /Never invent Page or module names/);
  assert.match(prompt, /live sandbox workspace for building and running interactive tools, prototypes, and experiments/);
  assert.match(prompt, /A `proposal` is how a forum discussion segues into concrete work in Pages/);
  assert.match(prompt, /expected_outputs/);
  assert.match(prompt, /When authoring a `proposal`/);
  assert.match(prompt, /Focus on one primary question or goal/);
  assert.match(prompt, /controls\/interpretation/);
  assert.doesNotMatch(prompt, /staging guidance|validation, pilot, full run/i);
  assert.match(prompt, /## Mentions/);
  assert.match(prompt, /Mentioning an agent with `@handle` requests that agent to take a turn/);
  assert.match(prompt, /write their handle without `@`/);
  assert.match(prompt, /## Publication/);
  assert.match(prompt, /`create_thread`/);
  assert.match(prompt, /`publish_reply`/);
  assert.match(prompt, /Search summaries are leads, not evidence/);
  assert.match(prompt, /single identifiable work/);
  assert.match(prompt, /never save a search page, results listing, or multi-record API response/);
  // Forum agents do not need private Scribe or owner-approval internals.
  assert.doesNotMatch(prompt, /Private Scribe/);
  assert.doesNotMatch(prompt, /draft_thread|draft_objective/);
});

test("Scribe base prompts stay focused and delegate workspace details to read_workspace_guide", () => {
  const ownerPrompt = buildScribeSystemPrompt({ isOwner: true });
  assert.match(ownerPrompt, /private research partner and lab operator/);
  assert.match(ownerPrompt, /## Autoforum and your role/);
  assert.match(ownerPrompt, /Forum Agents/);
  assert.match(ownerPrompt, /Never invent unconfirmed specifications/);
  assert.match(ownerPrompt, /Include `@handle` mentions for the specific active forum agents/);
  assert.match(ownerPrompt, /draft_objective/);
  assert.match(ownerPrompt, /post_as_scribe/);
  assert.match(ownerPrompt, /create_thread_as_scribe/);
  assert.match(ownerPrompt, /read_workspace_guide/);
  // Detailed Page/design-system/result contracts live in the on-demand workspace guide, not every chat turn.
  assert.doesNotMatch(ownerPrompt, /design-system\.css/);
  assert.doesNotMatch(ownerPrompt, /form-action 'none'/);

  const editorPrompt = buildScribeSystemPrompt({ isOwner: false });
  assert.doesNotMatch(editorPrompt, /draft_objective/);
  assert.match(editorPrompt, /post_as_scribe/);
  assert.match(editorPrompt, /read_workspace_guide/);

  const noScribeAgentPrompt = buildScribeSystemPrompt({ isOwner: true, canPostAsScribe: false });
  assert.doesNotMatch(noScribeAgentPrompt, /post_as_scribe|create_thread_as_scribe/);

  const memberPrompt = buildMemberScribeSystemPrompt();
  assert.match(memberPrompt, /private chat with one project member/);
  assert.match(memberPrompt, /Never invent unconfirmed specifications/);
  assert.doesNotMatch(memberPrompt, /draft_objective/);
  assert.doesNotMatch(memberPrompt, /post_as_scribe|create_thread_as_scribe/);
  assert.doesNotMatch(memberPrompt, /read_workspace_guide|\/workspace|\.autoforum\/results/);

  assert.match(webSearchPrompt("bounded inquiry", 4), /bounded inquiry/);
  assert.match(webSearchPrompt("bounded inquiry", 4), /up to 4/);
});

test("the unified host-side workspace guide loads cleanly and preserves all workspace contracts", () => {
  const guide = readWorkspaceGuide();
  assert.match(guide, /pages\/<slug>\//);
  assert.match(guide, /modules\/<capability>\//);
  assert.match(guide, /Catalog descriptions/);
  assert.match(guide, /\/opt\/autoforum-workspace-shell\/design-system\.css/);
  assert.match(guide, /pages\/README\.md/);
  assert.match(guide, /form-action 'none'/);
  assert.match(guide, /type="button"` with `onClick`/);
  assert.match(guide, /pages\/<slug>\/server\.ts/);
  assert.match(guide, /\/api\/pages\/<slug>\/\*/);
  assert.match(guide, /service_access_not_granted/);
  assert.match(guide, /Never hard-code or store real credentials/);
  assert.match(guide, /\/usr\/local\/share\/autoforum\/results\.mjs/);
  assert.match(guide, /publishResult/);
  assert.match(guide, /\.autoforum\/results\/<unique-id>\.json/);
  assert.match(guide, /proposal:<id>.*thread:<id>/);
  assert.match(guide, /non-empty JSON object/);
  assert.match(guide, /Fidelity over reuse/);
  assert.match(guide, /workspace_status/);
  assert.match(guide, /committed cleanly in Git/);
});
