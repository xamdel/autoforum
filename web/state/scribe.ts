// The Scribe's chat, outside any one page: which conversation is open in each project, the reply in flight, and the
// model it is asked with. A reply is one long request (the server answers when the Scribe has finished), so it is
// started here rather than in a component: it keeps running when you change page or close the dock, and the header
// can say that the Scribe is working or has replied.

import {
  api,
  type ChatMessage,
  type ChatStep,
  type Conversation,
  type ForumDraft,
  type ScribeStreamEvent,
  type Subforum,
  type ThreadDetail,
  type ThinkingLevel,
} from "../lib/api.ts";
import { describeError } from "../lib/format.ts";
import { invalidate, peekQuery, setQueryData } from "../lib/query.ts";
import { currentRoute, forumDraftPath, navigate } from "../lib/router.ts";
import { createStore, remembered } from "../lib/store.ts";
import { notify } from "../components/ui.tsx";
import { dock, revealForumDraft, showScribe } from "./dock.ts";
import { keys } from "./queries.ts";

export interface ScribeModel {
  provider: string;
  model: string;
  thinkingLevel: ThinkingLevel;
}

const MODEL_KEY = "autoforum.scribe.model";
const SELECTED_KEY = "autoforum.scribe.selected";

export const scribeModel = createStore<ScribeModel>({ provider: "", model: "", thinkingLevel: "off", ...remembered.read<Partial<ScribeModel>>(MODEL_KEY, {}) });

export function setScribeModel(next: ScribeModel): void {
  remembered.write(MODEL_KEY, next);
  scribeModel.set(next);
}

export const modelIsSet = (model: ScribeModel) => Boolean(model.provider.trim() && model.model.trim());
/** Only a completely untouched choice should inherit the first agent's model. */
export const scribeModelNeedsDefault = (model: ScribeModel) => !model.provider.trim() && !model.model.trim();

interface Pending {
  body: string;
  startedAt: number;
  /** How many messages the conversation showed when this was sent; the sent message shows until the list passes it. */
  base: number;
}

export interface LiveStream {
  startedAt: number;
  steps: ChatStep[];
  thinking: string;
  text: string;
  activity: { label: string; updatedAt: string } | null;
  /** Set once the SSE stream finishes cleanly so the UI can hand off to the persisted message without flashing. */
  doneMessageId?: number;
}

export interface ScribeFailure {
  message: string;
  body?: string;
}

interface ChatState {
  /** The conversation open in each project; "new" is one that does not exist until its first message is sent. */
  selected: Record<number, number | "new">;
  /** What a project's unsent new conversation will be anchored to. */
  anchors: Record<number, string | null>;
  /** Text handed to the composer from elsewhere ("Ask the Scribe about this post"). */
  prefill: { projectId: number; text: string; nonce: number } | null;
  pending: Record<number, Pending>;
  /** Live SSE step trace and streamed text for running conversations. */
  live: Record<number, LiveStream>;
  /** Monotonic send counter per conversation so the chat view can follow the turn across remounts. */
  sentNonce: Record<number, number>;
  failures: Record<number, ScribeFailure>;
  /** Conversations that got a reply while out of sight. */
  unread: Record<number, number>;
}

export const chat = createStore<ChatState>({
  selected: remembered.read<Record<number, number | "new">>(SELECTED_KEY, {}),
  anchors: {},
  prefill: null,
  pending: {},
  live: {},
  sentNonce: {},
  failures: {},
  unread: {},
});

const without = <T,>(record: Record<number, T>, id: number): Record<number, T> => {
  const { [id]: _removed, ...rest } = record;
  return rest;
};

let sendCounter = 0;

function upsertStep(steps: ChatStep[], incoming: ChatStep): ChatStep[] {
  const index = steps.findIndex((step) => step.id === incoming.id);
  if (index === -1) return [...steps, incoming];
  const next = steps.slice();
  next[index] = incoming;
  return next;
}

const activeStreams = new Map<number, EventSource>();

export function closeScribeStream(conversationId: number): void {
  const existing = activeStreams.get(conversationId);
  if (existing) {
    existing.close();
    activeStreams.delete(conversationId);
  }
}

export function clearLiveStream(conversationId: number): void {
  chat.set((state) => (state.live[conversationId] ? { ...state, live: without(state.live, conversationId) } : state));
}

function applyStreamEvent(projectId: number, conversationId: number, event: ScribeStreamEvent): void {
  if (event.type === "snapshot") {
    chat.set((state) => ({
      ...state,
      live: {
        ...state.live,
        [conversationId]: {
          startedAt: event.startedAt,
          steps: event.steps,
          thinking: event.thinking,
          text: event.text,
          activity: event.activity,
        },
      },
    }));
    return;
  }
  if (event.type === "step") {
    chat.set((state) => {
      const current = state.live[conversationId] ?? { startedAt: Date.now(), steps: [], thinking: "", text: "", activity: null };
      return {
        ...state,
        live: {
          ...state.live,
          [conversationId]: { ...current, steps: upsertStep(current.steps, event.step) },
        },
      };
    });
    return;
  }
  if (event.type === "thinking_delta") {
    chat.set((state) => {
      const current = state.live[conversationId] ?? { startedAt: Date.now(), steps: [], thinking: "", text: "", activity: null };
      return {
        ...state,
        live: {
          ...state.live,
          [conversationId]: { ...current, thinking: current.thinking + event.delta },
        },
      };
    });
    return;
  }
  if (event.type === "thinking_reset") {
    chat.set((state) => {
      const current = state.live[conversationId];
      if (!current || !current.thinking) return state;
      return {
        ...state,
        live: {
          ...state.live,
          [conversationId]: { ...current, thinking: "" },
        },
      };
    });
    return;
  }
  if (event.type === "text_delta") {
    chat.set((state) => {
      const current = state.live[conversationId] ?? { startedAt: Date.now(), steps: [], thinking: "", text: "", activity: null };
      return {
        ...state,
        live: {
          ...state.live,
          [conversationId]: { ...current, text: current.text + event.delta },
        },
      };
    });
    return;
  }
  if (event.type === "text_reset") {
    chat.set((state) => {
      const current = state.live[conversationId];
      if (!current || !current.text) return state;
      return {
        ...state,
        live: {
          ...state.live,
          [conversationId]: { ...current, text: "" },
        },
      };
    });
    return;
  }
  if (event.type === "activity") {
    chat.set((state) => {
      const current = state.live[conversationId] ?? { startedAt: Date.now(), steps: [], thinking: "", text: "", activity: null };
      return {
        ...state,
        live: {
          ...state.live,
          [conversationId]: { ...current, activity: event.activity },
        },
      };
    });
    return;
  }
  if (event.type === "done") {
    closeScribeStream(conversationId);
    if (event.status === "done" && event.messageId) {
      chat.set((state) => {
        const current = state.live[conversationId];
        if (!current) return state;
        return {
          ...state,
          live: { ...state.live, [conversationId]: { ...current, doneMessageId: event.messageId } },
        };
      });
    } else {
      clearLiveStream(conversationId);
    }
    invalidate(keys.messages(projectId, conversationId));
    invalidate(keys.conversations(projectId));
  }
}

/** Opens an SSE stream for a running Scribe conversation, replaying any steps so far. */
export function connectScribeStream(projectId: number, conversationId: number, options: { wait?: boolean } = {}): void {
  if (typeof EventSource === "undefined" || activeStreams.has(conversationId)) return;
  const suffix = options.wait ? "?wait=1" : "";
  const source = new EventSource(`/api/projects/${projectId}/conversations/${conversationId}/stream${suffix}`);
  activeStreams.set(conversationId, source);
  source.onmessage = (message) => {
    try {
      const event = JSON.parse(message.data) as ScribeStreamEvent;
      applyStreamEvent(projectId, conversationId, event);
    } catch {
      // Ignore malformed frames.
    }
  };
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED && activeStreams.get(conversationId) === source) {
      activeStreams.delete(conversationId);
    }
  };
}

export function selectChat(projectId: number, conversation: number | "new", anchor: string | null = null): void {
  chat.set((state) => {
    const selected = { ...state.selected, [projectId]: conversation };
    remembered.write(SELECTED_KEY, selected);
    return {
      ...state,
      selected,
      anchors: conversation === "new" ? { ...state.anchors, [projectId]: anchor } : state.anchors,
      unread: conversation === "new" ? state.unread : without(state.unread, conversation),
    };
  });
}

let prefillNonce = 0;

/**
 * Opens the Scribe with something to talk about. With an anchor, the latest conversation already anchored there is
 * continued (so a thread keeps one running conversation unless you start another); otherwise a new one is begun.
 */
export function askScribe(projectId: number, request: { anchor?: string | null; text?: string; fresh?: boolean } = {}): void {
  const anchor = request.anchor ?? null;
  const existing = anchor && !request.fresh
    ? (peekQuery<Conversation[]>(keys.conversations(projectId)) ?? []).find((conversation) => conversation.anchor === anchor)
    : undefined;
  if (existing) selectChat(projectId, existing.id);
  else if (anchor || request.fresh) selectChat(projectId, "new", anchor);
  if (request.text) chat.set((state) => ({ ...state, prefill: { projectId, text: request.text!, nonce: ++prefillNonce } }));
  showScribe();
}

export const takePrefill = () => chat.set((state) => (state.prefill ? { ...state, prefill: null } : state));
export const dismissFailure = (conversationId: number) => chat.set((state) => ({ ...state, failures: without(state.failures, conversationId) }));

/** Stops the server-side model run; aborting only the browser request would leave inference running. */
export async function stopScribe(projectId: number, conversationId: number): Promise<void> {
  await api(`/projects/${projectId}/conversations/${conversationId}/stop`, { method: "POST" });
}

function inSight(projectId: number, conversationId: number): boolean {
  return document.visibilityState === "visible"
    && Number(currentRoute().segments[0]) === projectId
    && dock.get().scribeOpen
    && chat.get().selected[projectId] === conversationId;
}

function forumContextFor(projectId: number) {
  const route = currentRoute();
  const viewingProject = Number(route.segments[0]) === projectId;
  const selectedDraft = Number(route.query.get("draft"));
  const draftId = viewingProject && ["forum", "t"].includes(route.segments[1] ?? "") && Number.isSafeInteger(selectedDraft) && selectedDraft > 0
    ? selectedDraft : undefined;
  const thread = viewingProject && route.segments[1] === "t"
    ? peekQuery<ThreadDetail>(keys.thread(projectId, Number(route.segments[2])))?.thread
    : undefined;
  const subforum = viewingProject && route.segments[1] === "forum"
    ? peekQuery<Subforum[]>(keys.subforums(projectId))?.find((item) => item.id === Number(route.query.get("subforum")))?.name
    : thread?.subforumName;
  return { route, draftId, thread, subforum };
}

function runReplyRequest(
  projectId: number,
  conversationId: number,
  options: {
    body?: string;
    retry?: boolean;
    base: number;
    model: ScribeModel;
    routeKey: string;
    draftId?: number;
    thread?: string;
    subforum?: string;
  },
): void {
  const { body, retry, base, model, routeKey, draftId, thread, subforum } = options;
  const startedAt = Date.now();
  const nonce = ++sendCounter;
  chat.set((state) => ({
    ...state,
    pending: { ...state.pending, [conversationId]: { body: body ?? "", startedAt, base } },
    live: { ...state.live, [conversationId]: { startedAt, steps: [], thinking: "", text: "", activity: null } },
    sentNonce: { ...state.sentNonce, [conversationId]: nonce },
    failures: without(state.failures, conversationId),
  }));
  const refresh = () => {
    invalidate(keys.messages(projectId, conversationId));
    invalidate(keys.conversations(projectId));
  };
  // The server stores the message and marks the conversation as running before the Scribe starts.
  window.setTimeout(refresh, 600);
  // Open the live SSE trace immediately (server holds ?wait=1 briefly while POST /replies claims the row).
  closeScribeStream(conversationId);
  connectScribeStream(projectId, conversationId, { wait: true });
  const settle = () => setQueryData<Conversation[]>(keys.conversations(projectId), (list) =>
    list?.map((each) => (each.id === conversationId ? { ...each, status: "idle" as const, activity: null } : each)));

  void api<{ message?: ChatMessage; stopped?: boolean; drafts?: Pick<ForumDraft, "id" | "threadId">[] }>(`/projects/${projectId}/conversations/${conversationId}/replies`, {
    method: "POST",
    json: {
      ...(retry ? { retry: true } : { body }),
      draftId,
      thread,
      subforum,
      provider: model.provider.trim(),
      model: model.model.trim(),
      thinkingLevel: model.thinkingLevel,
    },
  }).then(
    (result) => {
      closeScribeStream(conversationId);
      if (result.message) {
        setQueryData<ChatMessage[]>(keys.messages(projectId, conversationId), (current) => {
          if (!current || (!retry && current.length <= base)) return current;
          return current.some((item) => item.id === result.message!.id) ? current : [...current, result.message!];
        });
      }
      settle();
      chat.set((state) => ({
        ...state,
        pending: without(state.pending, conversationId),
        live: without(state.live, conversationId),
      }));
      const draft = result.drafts?.[0];
      const visible = inSight(projectId, conversationId);
      if (draft && visible && currentRoute().key === routeKey) {
        revealForumDraft();
        navigate(forumDraftPath(projectId, draft));
      }
      if (!result.stopped && !visible) {
        chat.set((state) => ({ ...state, unread: { ...state.unread, [conversationId]: projectId } }));
        notify("The Scribe has replied.", { onClick: () => (selectChat(projectId, conversationId), showScribe()) });
      }
    },
    (error: unknown) => {
      closeScribeStream(conversationId);
      settle();
      chat.set((state) => ({
        ...state,
        pending: without(state.pending, conversationId),
        live: without(state.live, conversationId),
        failures: { ...state.failures, [conversationId]: { message: describeError(error), body } },
      }));
    },
  ).finally(() => {
    refresh();
    // The Scribe may have written files, started an application, or produced results.
    invalidate(keys.drafts(projectId));
    invalidate(keys.objectiveDrafts(projectId));
    invalidate(keys.workspace(projectId));
    invalidate(keys.sandbox(projectId));
    invalidate(keys.serviceAccess(projectId));
    invalidate(keys.threadsPrefix(projectId));
    invalidate(keys.turns(projectId));
  });
}

/** Sends one message and waits, in the background, for the Scribe's reply. */
export async function sendToScribe(
  projectId: number,
  target: number | "new",
  body: string,
  shown: number,
  model: ScribeModel = scribeModel.get(),
): Promise<void> {
  const { route, draftId, thread, subforum } = forumContextFor(projectId);
  let conversationId: number;
  try {
    if (target === "new") {
      const anchor = chat.get().anchors[projectId] ?? null;
      const created = await api<{ conversation: Conversation }>(`/projects/${projectId}/conversations`, { method: "POST", json: anchor ? { anchor } : {} });
      conversationId = created.conversation.id;
      setQueryData<Conversation[]>(keys.conversations(projectId), (list) => [created.conversation, ...(list ?? [])]);
      selectChat(projectId, conversationId);
    } else {
      conversationId = target;
    }
  } catch (error) {
    throw new Error(describeError(error));
  }

  runReplyRequest(projectId, conversationId, {
    body,
    base: target === "new" ? 0 : shown,
    model,
    routeKey: route.key,
    draftId,
    thread: thread?.address,
    subforum,
  });
}

/** Retries the failed Scribe turn without duplicating a user message already stored in the conversation. */
export function retryScribe(
  projectId: number,
  conversationId: number,
  shown: number,
  hasUserTail: boolean,
  model: ScribeModel = scribeModel.get(),
): void {
  const failure = chat.get().failures[conversationId];
  const { route, draftId, thread, subforum } = forumContextFor(projectId);
  if (hasUserTail) {
    runReplyRequest(projectId, conversationId, {
      retry: true,
      body: failure?.body,
      base: shown,
      model,
      routeKey: route.key,
      draftId,
      thread: thread?.address,
      subforum,
    });
    return;
  }
  if (failure?.body) {
    runReplyRequest(projectId, conversationId, {
      body: failure.body,
      base: shown,
      model,
      routeKey: route.key,
      draftId,
      thread: thread?.address,
      subforum,
    });
  }
}
