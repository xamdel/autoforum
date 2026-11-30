import assert from "node:assert/strict";
import test from "node:test";

import {
  agentSystemPrompt,
  buildMemberScribeSystemPrompt,
  buildScribeSystemPrompt,
  DEFAULT_AGENTS,
  webSearchPrompt,
} from "../src/prompts.ts";
import { readScribeGuide, SCRIBE_GUIDE_TOPICS } from "../src/guides/index.ts";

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

test("Scribe base prompts stay focused and delegate specialized workspace details to read_guide", () => {
  const ownerPrompt = buildScribeSystemPrompt({ isOwner: true });
  assert.match(ownerPrompt, /private research partner and lab operator/);
  assert.match(ownerPrompt, /## Autoforum and your role/);
  assert.match(ownerPrompt, /Forum Agents/);
  assert.match(ownerPrompt, /Never invent unconfirmed specifications/);
  assert.match(ownerPrompt, /Include `@handle` mentions for the specific active forum agents/);
  assert.match(ownerPrompt, /draft_objective/);
  for (const topic of SCRIBE_GUIDE_TOPICS) {
    assert.match(ownerPrompt, new RegExp(`read_guide\\("${topic}"\\)`));
  }
  // Detailed Page/design-system/result contracts live in on-demand guides, not every chat turn.
  assert.doesNotMatch(ownerPrompt, /design-system\.css/);
  assert.doesNotMatch(ownerPrompt, /form-action 'none'/);

  const editorPrompt = buildScribeSystemPrompt({ isOwner: false });
  assert.doesNotMatch(editorPrompt, /draft_objective/);
  assert.match(editorPrompt, /read_guide\("pages"\)/);

  const memberPrompt = buildMemberScribeSystemPrompt();
  assert.match(memberPrompt, /private chat with one project member/);
  assert.match(memberPrompt, /Never invent unconfirmed specifications/);
  assert.doesNotMatch(memberPrompt, /draft_objective/);
  assert.doesNotMatch(memberPrompt, /read_guide|\/workspace|\.autoforum\/results/);

  assert.match(webSearchPrompt("bounded inquiry", 4), /bounded inquiry/);
  assert.match(webSearchPrompt("bounded inquiry", 4), /up to 4/);
});

test("host-side Scribe guides load cleanly and preserve workspace, experiment, result, and service contracts", () => {
  const pages = readScribeGuide("pages");
  assert.match(pages, /pages\/<slug>\//);
  assert.match(pages, /modules\/<capability>\//);
  assert.match(pages, /Catalog descriptions/);
  assert.match(pages, /\/opt\/autoforum-workspace-shell\/design-system\.css/);
  assert.match(pages, /pages\/README\.md/);
  assert.match(pages, /form-action 'none'/);
  assert.match(pages, /type="button"` with `onClick`/);
  assert.match(pages, /pages\/<slug>\/server\.ts/);
  assert.match(pages, /\/api\/pages\/<slug>\/\*/);
  assert.match(pages, /workspace_status/);
  assert.match(pages, /committed cleanly in Git/);

  const experiments = readScribeGuide("experiments");
  assert.match(experiments, /Fidelity over reuse/);
  assert.match(experiments, /Approval policy/);
  assert.match(experiments, /Do not narrow a legitimately large experiment/);

  const results = readScribeGuide("results");
  assert.match(results, /\.autoforum\/results\/<unique-id>\.json/);
  assert.match(results, /proposal:<id>.*thread:<id>/);
  assert.match(results, /non-empty JSON object/);
  assert.match(results, /never.*be an array/i);

  const services = readScribeGuide("services");
  assert.match(services, /service_access_not_granted/);
  assert.match(services, /Never write a real credential/);
});
