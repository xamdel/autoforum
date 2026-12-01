import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

import type { EnqueueAgentTurns } from "./agents/turns.ts";
import { hasExactBrowserOrigin, readBrowserUser } from "./auth/browser.ts";
import type { AppDatabase } from "./db.ts";
import type { AgentLog } from "./logging/agents.ts";
import { addressExists, formatAddress, parseAddress } from "./forum/addresses.ts";
import { saveForumDrafts, updateForumDraft } from "./forum/drafts.ts";
import { saveObjectiveDrafts, updateObjectiveDraft } from "./forum/objective-drafts.ts";
import { isProjectMember } from "./projects.ts";
import type { MessageStep } from "./schema.ts";
import type { ServiceAccess } from "./service-access/services.ts";
import type { ProjectSandboxIdentity } from "./sandbox/lifecycle.ts";
import {
  runScribe,
  SCRIBE_HISTORY_MESSAGE_LIMIT,
  type ScribeHistoryMessage,
  type ScribeSelection,
  type ScribeTextEvent,
  type ScribeToolActivity,
} from "./scribe.ts";

const createConversationInput = z.object({
  anchor: z.string().trim().max(100).nullable().optional(),
}).strict();

const replyInput = z.object({
  draftId: z.number().int().positive().optional(),
  thread: z.string().regex(/^thread:[1-9][0-9]*$/).max(100).optional(),
  subforum: z.string().trim().min(1).max(100).optional(),
  body: z.string().trim().min(1).max(100_000).optional(),
  retry: z.boolean().optional(),
  provider: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  model: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).default("off"),
}).strict().refine((data) => Boolean(data.body) || Boolean(data.retry), {
  message: "body_or_retry_required",
});

function positiveId(value: string): number | null {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function messageReferences(body: string): string[] {
  const references = new Set<string>();
  for (const match of body.matchAll(/\[\[([^\[\]]+)\]\]/g)) {
    const parsed = parseAddress(match[1]);
    if (parsed) references.add(formatAddress(parsed.prefix, parsed.localId, parsed.fragment));
  }
  return [...references];
}

function log(agentLog: AgentLog, event: string, details: Record<string, unknown>): void {
  void agentLog.write(event, details).catch((error) => console.error("Could not write Scribe agent log", error));
}

interface LiveScribeActivity {
  callId: string | null;
  label: string;
  updatedAt: string;
}

export type ScribeStreamEvent =
  | {
      type: "snapshot";
      status: "running";
      startedAt: number;
      steps: MessageStep[];
      thinking: string;
      text: string;
      activity: { label: string; updatedAt: string } | null;
    }
  | { type: "step"; step: MessageStep }
  | { type: "thinking_delta"; delta: string }
  | { type: "thinking_reset" }
  | { type: "text_delta"; delta: string }
  | { type: "text_reset" }
  | { type: "activity"; activity: { label: string; updatedAt: string } | null }
  | { type: "done"; status: "done" | "stopped" | "error" | "idle"; messageId?: number; error?: string };

const MAX_RECORDED_STEPS = 200;
const MAX_NOTE_LENGTH = 4_000;
const MAX_THINKING_LENGTH = 4_000;
const MAX_LIVE_TEXT_LENGTH = 200_000;
const MAX_TOOL_ERROR_LENGTH = 240;

/** Tracks live steps, real thinking, and streamed text for one active Scribe run and fans out SSE updates. */
export function createScribeRunTracker(options: { isOwner: boolean; now?: () => number }) {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const steps: MessageStep[] = [];
  const stepStartMs = new Map<string, number>();
  const subscribers = new Set<(event: ScribeStreamEvent) => void>();
  let noteSequence = 0;
  let thinkingSequence = 0;
  let liveThinking = "";
  let liveText = "";
  let finished: Extract<ScribeStreamEvent, { type: "done" }> | null = null;
  let activity: LiveScribeActivity | null = null;

  const emit = (event: ScribeStreamEvent) => {
    for (const subscriber of subscribers) subscriber(event);
  };

  const publicActivity = () => (activity ? { label: activity.label, updatedAt: activity.updatedAt } : null);

  const setActivity = (next: LiveScribeActivity | null) => {
    activity = next;
    emit({ type: "activity", activity: publicActivity() });
  };

  const promoteLiveThinking = (timestamp: string) => {
    const trimmed = liveThinking.trim();
    if (!trimmed) {
      if (liveThinking) {
        liveThinking = "";
        emit({ type: "thinking_reset" });
      }
      return;
    }
    liveThinking = "";
    emit({ type: "thinking_reset" });
    if (steps.length >= MAX_RECORDED_STEPS) return;
    const text = trimmed.length <= MAX_THINKING_LENGTH ? trimmed : `${trimmed.slice(0, MAX_THINKING_LENGTH - 1)}…`;
    const thought: MessageStep = {
      kind: "thinking",
      id: `think-${++thinkingSequence}`,
      text,
      createdAt: timestamp,
    };
    steps.push(thought);
    emit({ type: "step", step: thought });
  };

  const promoteLiveTextToNote = (timestamp: string) => {
    const trimmed = liveText.trim();
    if (!trimmed) {
      if (liveText) {
        liveText = "";
        emit({ type: "text_reset" });
      }
      return;
    }
    liveText = "";
    emit({ type: "text_reset" });
    if (steps.length >= MAX_RECORDED_STEPS) return;
    const text = trimmed.length <= MAX_NOTE_LENGTH ? trimmed : `${trimmed.slice(0, MAX_NOTE_LENGTH - 1)}…`;
    const note: MessageStep = {
      kind: "note",
      id: `note-${++noteSequence}`,
      text,
      createdAt: timestamp,
    };
    steps.push(note);
    emit({ type: "step", step: note });
  };

  return {
    startedAt,
    getActivity: publicActivity,
    snapshot(): ScribeStreamEvent {
      if (finished) return finished;
      return {
        type: "snapshot",
        status: "running",
        startedAt,
        steps: steps.map((step) => ({ ...step })),
        thinking: liveThinking,
        text: liveText,
        activity: publicActivity(),
      };
    },
    subscribe(listener: (event: ScribeStreamEvent) => void): () => void {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    onTextEvent(event: ScribeTextEvent) {
      if (finished) return;
      if (event.type === "thinking_reset") {
        if (liveThinking) {
          liveThinking = "";
          emit({ type: "thinking_reset" });
        }
        return;
      }
      if (event.type === "thinking_delta") {
        if (!event.delta || liveThinking.length >= MAX_THINKING_LENGTH) return;
        const room = MAX_THINKING_LENGTH - liveThinking.length;
        const chunk = event.delta.length <= room ? event.delta : event.delta.slice(0, room);
        liveThinking += chunk;
        emit({ type: "thinking_delta", delta: chunk });
        return;
      }
      if (event.type === "text_reset") {
        if (liveText) {
          liveText = "";
          emit({ type: "text_reset" });
        }
        return;
      }
      if (!event.delta || liveText.length >= MAX_LIVE_TEXT_LENGTH) return;
      if (liveThinking.trim()) promoteLiveThinking(new Date(now()).toISOString());
      const room = MAX_LIVE_TEXT_LENGTH - liveText.length;
      const chunk = event.delta.length <= room ? event.delta : event.delta.slice(0, room);
      liveText += chunk;
      emit({ type: "text_delta", delta: chunk });
    },
    onToolActivity(tool: ScribeToolActivity) {
      if (finished) return;
      const currentMs = now();
      const timestamp = new Date(currentMs).toISOString();
      const maskWorkspace = !options.isOwner && tool.toolName.includes("workspace");
      if (tool.phase === "start") {
        promoteLiveThinking(timestamp);
        promoteLiveTextToNote(timestamp);
        const label = maskWorkspace ? "Working on project Pages…" : describeScribeToolActivity(tool);
        if (steps.length < MAX_RECORDED_STEPS) {
          const step: MessageStep = {
            kind: "tool",
            id: tool.callId,
            toolName: tool.toolName,
            label,
            status: "running",
            startedAt: timestamp,
          };
          steps.push(step);
          stepStartMs.set(tool.callId, currentMs);
          emit({ type: "step", step: { ...step } });
        }
        setActivity({ callId: tool.callId, label, updatedAt: timestamp });
        return;
      }

      const existing = steps.find((step): step is Extract<MessageStep, { kind: "tool" }> =>
        step.kind === "tool" && step.id === tool.callId);
      if (existing) {
        const started = stepStartMs.get(tool.callId);
        existing.status = tool.isError ? "error" : "done";
        existing.finishedAt = timestamp;
        if (started !== undefined) existing.durationMs = Math.max(0, currentMs - started);
        if (tool.isError) {
          existing.error = maskWorkspace
            ? "Workspace action failed."
            : clipped(tool.error, MAX_TOOL_ERROR_LENGTH) ?? "Tool failed.";
        }
        emit({ type: "step", step: { ...existing } });
      }
      const stillRunning = [...steps].reverse().find((step): step is Extract<MessageStep, { kind: "tool" }> =>
        step.kind === "tool" && step.status === "running");
      if (stillRunning) {
        setActivity({ callId: stillRunning.id, label: stillRunning.label, updatedAt: timestamp });
      } else if (activity?.callId === tool.callId) {
        setActivity(null);
      }
    },
    persistedSteps(): MessageStep[] {
      return steps.map((step) => (step.kind === "tool" && step.status === "running"
        ? { ...step, status: "done" as const }
        : { ...step }));
    },
    finish(outcome: Omit<Extract<ScribeStreamEvent, { type: "done" }>, "type">) {
      if (finished) return;
      finished = { type: "done", ...outcome };
      emit(finished);
      subscribers.clear();
    },
  };
}

type ScribeRunTracker = ReturnType<typeof createScribeRunTracker>;

interface ActiveScribeRun {
  projectId: number;
  userId: number;
  controller: AbortController;
  tracker: ScribeRunTracker;
}

interface ScribeProject extends ProjectSandboxIdentity {
  scribeProvider: string | null;
  scribeModel: string | null;
  scribeThinkingLevel: ScribeSelection["thinkingLevel"];
  canEditWorkspace: boolean;
}

function clipped(value: unknown, length = 100): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const clean = value.trim().replace(/\s+/g, " ");
  return clean.length <= length ? clean : `${clean.slice(0, length - 1)}…`;
}

function quoted(value: unknown): string | null {
  const text = clipped(value, 80);
  return text ? `“${text}”` : null;
}

/** Produces the bounded user-facing summary of one observable Scribe tool call. */
export function describeScribeToolActivity(activity: ScribeToolActivity): string {
  const input = activity.input ?? {};
  switch (activity.toolName) {
    case "read_address": {
      const address = clipped(input.address);
      return address ? `Reading [[${address}]]…` : "Reading a forum record…";
    }
    case "draft_thread":
      return "Drafting a thread\u2026";
    case "draft_reply":
      return "Drafting a reply\u2026";
    case "read_draft":
      return "Reading your draft\u2026";
    case "edit_draft":
      return "Revising your draft\u2026";
    case "draft_objective":
      return "Drafting a research objective\u2026";
    case "read_objective_draft":
      return "Reading your objective draft\u2026";
    case "edit_objective_draft":
      return "Revising your objective draft\u2026";
    case "read_workspace_guide":
      return "Reading the workspace guide…";
    case "post_as_scribe":
      return "Posting a reply as @scribe…";
    case "create_thread_as_scribe":
      return "Creating a thread as @scribe…";
    case "search_forum":
      return `Searching the forum${quoted(input.query) ? ` for ${quoted(input.query)}` : ""}…`;
    case "web_search":
      return `Searching the web${quoted(input.query) ? ` for ${quoted(input.query)}` : ""}…`;
    case "read_web": {
      const url = clipped(input.url, 120);
      return url ? `Reading ${url}…` : "Reading a web source…";
    }
    case "save_source":
      return `Saving a source${quoted(input.url) ? ` from ${quoted(input.url)}` : ""}…`;
    case "read_source": {
      const address = clipped(input.address);
      return address ? `Reading [[${address}]]…` : "Reading a source…";
    }
    case "list_workspace": {
      const target = clipped(input.path);
      return target ? `Listing ${target}…` : "Listing the workspace…";
    }
    case "read_workspace_file": {
      const target = clipped(input.path);
      return target ? `Reading ${target}…` : "Reading a workspace file…";
    }
    case "write_workspace_file": {
      const target = clipped(input.path);
      return target ? `Writing ${target}…` : "Writing a workspace file…";
    }
    case "workspace_status":
      return "Checking the workspace build…";
    case "run_workspace_command": {
      const argv = Array.isArray(input.argv) ? input.argv.filter((part): part is string => typeof part === "string") : [];
      const shell = argv[0] === "sh" || argv[0] === "bash" || argv[0] === "zsh";
      const command = shell ? null : clipped(argv.slice(0, 4).join(" "), 100);
      return command ? `Running ${command}…` : "Running a workspace command…";
    }
    default:
      return `Using ${activity.toolName.replaceAll("_", " ")}…`;
  }
}

/** Scribe calls run only in this process, so none can remain active across a restart. */
export async function reconcileScribeConversations(database: AppDatabase): Promise<number> {
  const result = await database.pool.query(
    "update conversation set status = 'idle', updated_at = now() where status = 'running'",
  );
  return result.rowCount ?? 0;
}

export function createChatRoutes(
  database: AppDatabase,
  agentLog: AgentLog,
  serviceAccess?: ServiceAccess,
  preparePages?: (project: ProjectSandboxIdentity) => Promise<unknown>,
  enqueueTurns: EnqueueAgentTurns = async () => undefined,
) {
  const routes = new Hono();
  const activeRuns = new Map<number, ActiveScribeRun>();
  const runWaiters = new Map<number, Set<(run: ActiveScribeRun) => void>>();

  const registerActiveRun = (conversationId: number, run: ActiveScribeRun) => {
    activeRuns.set(conversationId, run);
    const waiters = runWaiters.get(conversationId);
    if (waiters) {
      runWaiters.delete(conversationId);
      for (const wake of waiters) wake(run);
    }
  };

  const waitForActiveRun = (
    conversationId: number,
    projectId: number,
    userId: number,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<ActiveScribeRun | null> => {
    const existing = activeRuns.get(conversationId);
    if (existing?.projectId === projectId && existing.userId === userId) return Promise.resolve(existing);
    if (timeoutMs <= 0 || signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const done = (run: ActiveScribeRun | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const set = runWaiters.get(conversationId);
        if (set) {
          set.delete(onRun);
          if (!set.size) runWaiters.delete(conversationId);
        }
        resolve(run);
      };
      const onRun = (run: ActiveScribeRun) => {
        if (run.projectId === projectId && run.userId === userId) done(run);
      };
      const onAbort = () => done(null);
      const timer = setTimeout(() => done(null), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      const set = runWaiters.get(conversationId) ?? new Set();
      set.add(onRun);
      runWaiters.set(conversationId, set);
    });
  };

  routes.get("/projects/:projectId/conversations", async (context) => {
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    const projectId = positiveId(context.req.param("projectId"));
    if (!projectId || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "project_not_found" }, 404);
    }
    const result = await database.pool.query(
      `select c.row_id as id, c.anchor, c.status, c.created_at as "createdAt", c.updated_at as "updatedAt",
              count(m.row_id)::int as "messageCount",
              (select left(first_message.body, 160) from message first_message
                where first_message.conversation_id = c.row_id and first_message.role = 'user'
                order by first_message.row_id limit 1) as preview
         from conversation c left join message m on m.conversation_id = c.row_id
        where c.project_id = $1 and c.user_id = $2
        group by c.row_id
        order by c.updated_at desc`,
      [projectId, actor.id],
    );
    return context.json({
      conversations: result.rows.map((conversation) => {
        const active = activeRuns.get(Number(conversation.id));
        const activity = active?.projectId === projectId && active.userId === actor.id
          ? active.tracker.getActivity()
          : null;
        return {
          ...conversation,
          activity,
        };
      }),
    });
  });

  routes.post("/projects/:projectId/conversations", async (context) => {
    if (!hasExactBrowserOrigin(context)) return context.json({ error: "invalid_origin" }, 403);
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    const projectId = positiveId(context.req.param("projectId"));
    if (!projectId || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "project_not_found" }, 404);
    }
    const input = createConversationInput.safeParse(await context.req.json().catch(() => ({})));
    if (!input.success) return context.json({ error: "invalid_input" }, 400);
    const anchor = input.data.anchor || null;
    if (anchor) {
      const client = await database.pool.connect();
      try {
        if (!await addressExists(client, projectId, anchor)) return context.json({ error: "anchor_not_found" }, 400);
      } finally {
        client.release();
      }
    }
    const inserted = await database.pool.query(
      `insert into conversation (project_id, user_id, anchor)
       values ($1, $2, $3)
       returning row_id as id, anchor, status, created_at as "createdAt", updated_at as "updatedAt"`,
      [projectId, actor.id, anchor],
    );
    return context.json({ conversation: { ...inserted.rows[0], messageCount: 0, preview: null, activity: null } }, 201);
  });

  routes.get("/projects/:projectId/conversations/:conversationId/messages", async (context) => {
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    const projectId = positiveId(context.req.param("projectId"));
    const conversationId = positiveId(context.req.param("conversationId"));
    if (!projectId || !conversationId || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "conversation_not_found" }, 404);
    }
    const conversation = await database.pool.query(
      `select row_id as id, anchor, status, created_at as "createdAt", updated_at as "updatedAt"
         from conversation where row_id = $1 and project_id = $2 and user_id = $3`,
      [conversationId, projectId, actor.id],
    );
    if (!conversation.rows[0]) return context.json({ error: "conversation_not_found" }, 404);
    const messages = await database.pool.query(
      `select row_id as id, role, body, refs, steps, created_at as "createdAt"
         from message where conversation_id = $1 and project_id = $2 order by row_id`,
      [conversationId, projectId],
    );
    return context.json({ conversation: conversation.rows[0], messages: messages.rows });
  });

  routes.get("/projects/:projectId/conversations/:conversationId/stream", async (context) => {
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    const projectId = positiveId(context.req.param("projectId"));
    const conversationId = positiveId(context.req.param("conversationId"));
    if (!projectId || !conversationId || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "conversation_not_found" }, 404);
    }
    const conversation = await database.pool.query<{ status: string }>(
      "select status from conversation where row_id = $1 and project_id = $2 and user_id = $3",
      [conversationId, projectId, actor.id],
    );
    if (!conversation.rows[0]) return context.json({ error: "conversation_not_found" }, 404);

    const shouldWait = context.req.query("wait") === "1" || conversation.rows[0].status === "running";
    context.header("Cache-Control", "no-cache, no-transform");
    context.header("X-Accel-Buffering", "no");

    return streamSSE(context, async (stream) => {
      const abort = new AbortController();
      stream.onAbort(() => abort.abort());

      const run = await waitForActiveRun(conversationId, projectId, actor.id, abort.signal, shouldWait ? 3_000 : 0);
      if (abort.signal.aborted) return;
      if (!run) {
        await stream.writeSSE({ data: JSON.stringify({ type: "done", status: "idle" } satisfies ScribeStreamEvent) });
        return;
      }

      const queue: ScribeStreamEvent[] = [];
      let wake: (() => void) | null = null;
      const push = (event: ScribeStreamEvent) => {
        queue.push(event);
        wake?.();
        wake = null;
      };

      const initial = run.tracker.snapshot();
      if (initial.type === "done") {
        await stream.writeSSE({ data: JSON.stringify(initial) });
        return;
      }
      const unsubscribe = run.tracker.subscribe(push);
      const keepalive = setInterval(() => {
        void stream.write(": ping\n\n").catch(() => abort.abort());
      }, 15_000);
      abort.signal.addEventListener("abort", () => {
        wake?.();
        wake = null;
      }, { once: true });

      try {
        await stream.writeSSE({ data: JSON.stringify(initial) });
        while (!abort.signal.aborted) {
          while (queue.length && !abort.signal.aborted) {
            const event = queue.shift()!;
            await stream.writeSSE({ data: JSON.stringify(event) });
            if (event.type === "done") return;
          }
          if (abort.signal.aborted) break;
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      } finally {
        clearInterval(keepalive);
        unsubscribe();
      }
    });
  });

  routes.post("/projects/:projectId/conversations/:conversationId/stop", async (context) => {
    if (!hasExactBrowserOrigin(context)) return context.json({ error: "invalid_origin" }, 403);
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    const projectId = positiveId(context.req.param("projectId"));
    const conversationId = positiveId(context.req.param("conversationId"));
    if (!projectId || !conversationId || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "conversation_not_found" }, 404);
    }
    const conversation = await database.pool.query(
      "select status from conversation where row_id = $1 and project_id = $2 and user_id = $3",
      [conversationId, projectId, actor.id],
    );
    if (!conversation.rows[0]) return context.json({ error: "conversation_not_found" }, 404);
    const active = activeRuns.get(conversationId);
    if (active?.projectId === projectId && active.userId === actor.id) {
      active.controller.abort();
      return context.json({ stopping: true });
    }
    return context.json({ stopping: false });
  });

  routes.post("/projects/:projectId/conversations/:conversationId/replies", async (context) => {
    if (!hasExactBrowserOrigin(context)) return context.json({ error: "invalid_origin" }, 403);
    const actor = await readBrowserUser(context, database);
    if (!actor) return context.json({ error: "unauthenticated" }, 401);
    const projectId = positiveId(context.req.param("projectId"));
    const conversationId = positiveId(context.req.param("conversationId"));
    if (!projectId || !conversationId || !await isProjectMember(database, actor.id, projectId)) {
      return context.json({ error: "conversation_not_found" }, 404);
    }
    const input = replyInput.safeParse(await context.req.json().catch(() => null));
    if (!input.success) return context.json({ error: "invalid_input" }, 400);
    const project = await database.pool.query<ScribeProject>(
      `select p.row_id as "projectId", p.public_id as "publicId",
              (u.is_owner or membership.can_edit_workspace) as "canEditWorkspace",
              coalesce(p.scribe_provider, fallback.config ->> 'provider') as "scribeProvider",
              coalesce(p.scribe_model, fallback.config ->> 'model') as "scribeModel",
              case when p.scribe_provider is null
                then coalesce(fallback.config ->> 'thinkingLevel', 'off')
                else p.scribe_thinking_level end as "scribeThinkingLevel"
         from project p
         join project_member membership on membership.project_id = p.row_id and membership.user_id = $2
         join forum_user u on u.row_id = membership.user_id and u.disabled_at is null
         left join lateral (
           select u.agent_config as config
             from project_member m join forum_user u on u.row_id = m.user_id
            where m.project_id = p.row_id
              and u.kind = 'agent' and u.disabled_at is null and u.agent_config is not null
            order by (lower(u.handle) = 'scribe') desc, u.row_id limit 1
         ) fallback on true
        where p.row_id = $1`,
      [projectId, actor.id],
    );
    const workspaceProject = project.rows[0];
    if (!workspaceProject) return context.json({ error: "conversation_not_found" }, 404);
    let selection: ScribeSelection;
    if (actor.isOwner) selection = input.data;
    else {
      if (!workspaceProject.scribeProvider || !workspaceProject.scribeModel) {
        return context.json({ error: "scribe_model_not_configured" }, 409);
      }
      selection = {
        provider: workspaceProject.scribeProvider,
        model: workspaceProject.scribeModel,
        thinkingLevel: workspaceProject.scribeThinkingLevel,
      };
    }

    let anchor: string | null;
    const client = await database.pool.connect();
    try {
      await client.query("begin");
      const claimed = await client.query(
        `update conversation set status = 'running', updated_at = now()
          where row_id = $1 and project_id = $2 and user_id = $3
            and status = 'idle'
        returning row_id, anchor`,
        [conversationId, projectId, actor.id],
      );
      if (!claimed.rows[0]) {
        const exists = await client.query(
          "select status from conversation where row_id = $1 and project_id = $2 and user_id = $3",
          [conversationId, projectId, actor.id],
        );
        await client.query("rollback");
        return exists.rows[0]
          ? context.json({ error: "conversation_busy" }, 409)
          : context.json({ error: "conversation_not_found" }, 404);
      }
      anchor = claimed.rows[0].anchor;
      if (input.data.retry) {
        const latest = await client.query<{ role: string }>(
          "select role from message where conversation_id = $1 and project_id = $2 order by row_id desc limit 1",
          [conversationId, projectId],
        );
        if (latest.rows[0]?.role !== "user") {
          await client.query("rollback");
          return context.json({ error: "nothing_to_retry" }, 409);
        }
      } else {
        const body = input.data.body!;
        await client.query(
          `insert into message (project_id, conversation_id, author_user_id, role, body, refs)
           values ($1, $2, $3, 'user', $4, $5)`,
          [projectId, conversationId, actor.id, body, messageReferences(body)],
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    const replyController = new AbortController();
    const tracker = createScribeRunTracker({ isOwner: actor.isOwner });
    registerActiveRun(conversationId, { projectId, userId: actor.id, controller: replyController, tracker });
    try {
      const historyResult = await database.pool.query<ScribeHistoryMessage>(
        `select recent.role, concat_ws(E'\\n\\n', recent.body, drafts.content, objective_drafts.content) as body from (
           select row_id, role, body from message
            where conversation_id = $1 and project_id = $2
            order by row_id desc limit $3
         ) recent
         left join lateral (
           select string_agg(concat_ws(E'\\n', coalesce(d.title, 'Reply to ' || coalesce(d.reply_to, 'thread:' || t.local_id)), d.body),
                             E'\\n\\n' order by d.row_id) as content
           from forum_draft d left join thread t on t.row_id = d.thread_id where d.message_id = recent.row_id
         ) drafts on true
         left join lateral (
           select string_agg(concat_ws(E'\\n', coalesce('Research objective draft: ' || od.label, 'Research objective draft'), od.body),
                             E'\\n\\n' order by od.row_id) as content
           from objective_draft od where od.message_id = recent.row_id
         ) objective_drafts on true
         order by recent.row_id`,
        [conversationId, projectId, SCRIBE_HISTORY_MESSAGE_LIMIT],
      );
      const reply = await runScribe(
        database,
        agentLog,
        conversationId,
        projectId,
        actor.id,
        historyResult.rows,
        selection,
        workspaceProject,
        workspaceProject.canEditWorkspace,
        actor.isOwner,
        serviceAccess,
        (activity) => tracker.onToolActivity(activity),
        replyController.signal,
        preparePages,
        { thread: input.data.thread, anchor, subforum: input.data.subforum, draftId: input.data.draftId },
        enqueueTurns,
        (event) => tracker.onTextEvent(event),
      );
      if (replyController.signal.aborted) throw new Error("scribe_stopped");
      const persistedSteps = tracker.persistedSteps();
      const completion = await database.pool.connect();
      try {
        await completion.query("begin");
        const completed = await completion.query(
          `update conversation set status = 'idle', updated_at = now()
            where row_id = $1 and project_id = $2 and user_id = $3 and status = 'running'
          returning row_id`,
          [conversationId, projectId, actor.id],
        );
        if (!completed.rows[0]) throw new Error("conversation_completion_failed");
        if (replyController.signal.aborted) throw new Error("scribe_stopped");
        const inserted = await completion.query(
          `insert into message (project_id, conversation_id, role, body, refs, steps)
           values ($1, $2, 'assistant', $3, $4, $5::jsonb)
           returning row_id as id, role, body, refs, steps, created_at as "createdAt"`,
          [projectId, conversationId, reply.text, messageReferences(reply.text), JSON.stringify(persistedSteps)],
        );
        const drafts = await saveForumDrafts(completion, inserted.rows[0].id, reply.drafts);
        for (const edit of reply.edits.sort((a, b) => a.id - b.id)) {
          const fields = edit.threadId === null ? edit : { body: edit.body };
          if (!await updateForumDraft(completion, projectId, actor.id, edit.id, edit.revision, fields)) {
            throw new Error("draft_changed");
          }
          drafts.push({ id: edit.id, threadId: edit.threadId });
        }
        const objectiveDrafts = await saveObjectiveDrafts(completion, inserted.rows[0].id, reply.objectiveDrafts);
        for (const edit of reply.objectiveEdits.sort((a, b) => a.id - b.id)) {
          if (!await updateObjectiveDraft(completion, projectId, actor.id, edit.id, edit.revision, { label: edit.label, body: edit.body })) {
            throw new Error("draft_changed");
          }
          objectiveDrafts.push({ id: edit.id });
        }
        if (replyController.signal.aborted) throw new Error("scribe_stopped");
        await completion.query("commit");
        tracker.finish({ status: "done", messageId: Number(inserted.rows[0].id) });
        return context.json({ message: inserted.rows[0], drafts, objectiveDrafts }, 201);
      } catch (error) {
        await completion.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        completion.release();
      }
    } catch (error) {
      await database.pool.query(
        "update conversation set status = 'idle', updated_at = now() where row_id = $1 and project_id = $2 and user_id = $3",
        [conversationId, projectId, actor.id],
      ).catch(() => undefined);
      if (replyController.signal.aborted) {
        tracker.finish({ status: "stopped" });
        log(agentLog, "scribe.stopped", { conversationId });
        return context.json({ stopped: true });
      }
      if (error instanceof Error && error.message === "draft_changed") {
        tracker.finish({ status: "error", error: "draft_changed" });
        return context.json({ error: "draft_changed" }, 409);
      }
      log(agentLog, "scribe.failed", {
        conversationId,
        error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error),
      });
      const message = error instanceof Error ? error.message : "scribe_failed";
      tracker.finish({ status: "error", error: message });
      const status = message.startsWith("model_not_found:") ? 422 : 502;
      return context.json({ error: message }, status);
    } finally {
      tracker.finish({ status: "error" });
      if (activeRuns.get(conversationId)?.controller === replyController) activeRuns.delete(conversationId);
    }
  });

  return routes;
}
