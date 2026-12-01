// The Scribe's chat: the one place you talk to it, docked beside whatever page you are on. Everything else that
// mentions the Scribe ("Ask the Scribe" on a post or proposal) opens this with something to start from.
//
// A conversation is private to you. Its header names it and switches between conversations; a bar under the header
// says what it is about when it was started from a thread or a record. Your messages sit on the right; the Scribe's
// replies link to private drafts in the forum. The model is chosen in the composer.

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  api,
  type AgentRecord,
  type ChatMessage,
  type ChatStep,
  type Conversation,
  type ForumDraft,
  type ObjectiveDraft,
  type ResearchObjective,
  type ThinkingLevel,
} from "../lib/api.ts";
import { describeError, plural } from "../lib/format.ts";
import { invalidate, setQueryData } from "../lib/query.ts";
import { addressLink, forumDraftPath, useRoute } from "../lib/router.ts";
import { Markdown, plainLine, Reference } from "../components/Markdown.tsx";
import { ModelPicker } from "../components/ModelPicker.tsx";
import { SmartTextarea } from "../components/SmartTextarea.tsx";
import {
  copyText, Dots, flash, flashFailure, icons, KindIcon, PanelFrame, Popover, Time, Timer, useAutoGrow,
} from "../components/ui.tsx";
import { dock, hideScribe, revealForumDraft, toggleScribeExpanded } from "../state/dock.ts";
import { useProject } from "../state/project.tsx";
import { keys, useAgents, useConversations, useForumDrafts, useMessages, useModelApiKeys, useObjectiveDrafts, usePreview } from "../state/queries.ts";
import {
  chat, clearLiveStream, connectScribeStream, dismissFailure, modelIsSet, retryScribe, scribeModel, scribeModelNeedsDefault,
  selectChat, sendToScribe, setScribeModel, stopScribe, takePrefill, type LiveStream, type ScribeModel,
} from "../state/scribe.ts";

/** Unsent text, by conversation, so closing the dock or switching conversations never loses it. */
const unsent = new Map<string, string>();

const THINKING: Array<[ThinkingLevel, string]> = [
  ["off", "Off"], ["minimal", "Minimal"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra high"],
];

const titleOf = (conversation: Conversation | undefined) => (conversation ? plainLine(conversation.preview, 64) || "New conversation" : "New conversation");

// ---------------------------------------------------------------------------------------------- the model chip

export function ModelForm({ model, agents, showAgentShortcuts = false, update = setScribeModel, save }: {
  model: ScribeModel;
  agents: AgentRecord[];
  showAgentShortcuts?: boolean;
  update?(model: ScribeModel): void;
  save?: { disabled: boolean; run(): void };
}) {
  const { isOwner } = useProject();
  const apiKeys = useModelApiKeys(isOwner);
  const profiles = agents.filter((agent) => agent.profile && !agent.disabledAt);
  const providers = [...new Set([
    model.provider,
    "chatgpt",
    "claude-code",
    ...profiles.map((agent) => agent.profile!.provider),
    ...(apiKeys.data ?? []).filter((provider) => provider.configured).map((provider) => provider.id),
  ].filter(Boolean))].sort();
  return (
    <div className="model-form form">
      {save ? <div className="model-form-save"><button type="button" className="primary" disabled={save.disabled} onClick={save.run}>Save</button></div> : null}
      <label>
        Provider
        <select value={model.provider} onChange={(event) => update({ ...model, provider: event.target.value, model: "" })}>
          {!model.provider ? <option value="">Choose a provider</option> : null}
          {providers.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
        </select>
      </label>
      <label>
        Model
        <ModelPicker provider={model.provider} value={model.model} onChange={(selected) => update({ ...model, model: selected })} />
      </label>
      <label>
        Thinking
        <select value={model.thinkingLevel} onChange={(event) => update({ ...model, thinkingLevel: event.target.value as ThinkingLevel })}>
          {THINKING.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      {model.provider === "chatgpt" ? <p className="muted small">Uses the installation's connected ChatGPT plan.</p> : null}
      {model.provider === "claude-code" ? <p className="muted small">Uses your official Claude Code login on this computer. This provider is available to the Scribe only.</p> : null}
      {showAgentShortcuts && profiles.length ? (
        <div className="model-same small">
          <span className="muted">Same as</span>
          {profiles.slice(0, 6).map((agent) => (
            <button type="button" className="link" key={agent.userId} onClick={() => update({ provider: agent.profile!.provider, model: agent.profile!.model, thinkingLevel: agent.profile!.thinkingLevel })}>
              @{agent.handle}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- messages

function InlineObjectiveDraft({ draft, projectId }: { draft: ObjectiveDraft; projectId: number }) {
  const [edit, setEdit] = useState<{ label: string; body: string; revision: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const endpoint = `/projects/${projectId}/objective-drafts/${draft.id}`;

  async function save() {
    if (!edit || busy) return;
    const label = edit.label.trim() || null;
    const body = edit.body.trim();
    if (!body) return;
    setBusy(true);
    try {
      await api(endpoint, { method: "PATCH", json: { label, body, revision: edit.revision } });
      setQueryData<ObjectiveDraft[]>(keys.objectiveDrafts(projectId), (list) => list?.map((row) =>
        row.id === draft.id ? { ...row, label, body, revision: edit.revision + 1 } : row));
      setEdit(null);
    } catch (error) {
      flashFailure(error);
    } finally {
      invalidate(keys.objectiveDrafts(projectId));
      setBusy(false);
    }
  }

  async function publish() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await api<{ objective: ResearchObjective }>(`${endpoint}/publish`, {
        method: "POST",
        json: { revision: draft.revision },
      });
      setQueryData<ObjectiveDraft[]>(keys.objectiveDrafts(projectId), (list) => list?.filter((row) => row.id !== draft.id));
      invalidate(keys.objectives(projectId));
      invalidate(keys.objectiveDrafts(projectId));
      flash(`Added research objective ${result.objective.address}`, "ok");
    } catch (error) {
      flashFailure(error);
      invalidate(keys.objectiveDrafts(projectId));
    } finally {
      setBusy(false);
    }
  }

  async function discard() {
    if (busy) return;
    setBusy(true);
    try {
      await api(endpoint, { method: "DELETE" });
      setQueryData<ObjectiveDraft[]>(keys.objectiveDrafts(projectId), (list) => list?.filter((row) => row.id !== draft.id));
      invalidate(keys.objectiveDrafts(projectId));
    } catch (error) {
      flashFailure(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="objective-draft" aria-label="Research objective draft">
      <header className="objective-draft-head">
        <span className="draft-label">Objective draft</span>
        {!edit && draft.label ? <strong>{draft.label}</strong> : null}
      </header>
      {edit ? (
        <form className="form objective-draft-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label>
            Short title <span className="muted">(optional)</span>
            <input
              autoFocus
              maxLength={200}
              value={edit.label}
              onChange={(event) => setEdit({ ...edit, label: event.target.value })}
            />
          </label>
          <label>
            Objective
            <textarea
              required
              rows={3}
              maxLength={100_000}
              value={edit.body}
              onChange={(event) => setEdit({ ...edit, body: event.target.value })}
            />
          </label>
          <div className="row">
            <button type="submit" className="primary" disabled={busy || !edit.body.trim()}>Save draft</button>
            <button type="button" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </form>
      ) : (
        <>
          <Markdown text={draft.body} />
          <footer className="objective-draft-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void publish()}>Add objective</button>
            <button type="button" disabled={busy} onClick={() => setEdit({ label: draft.label ?? "", body: draft.body, revision: draft.revision })}>Edit</button>
            <button type="button" className="link" disabled={busy} onClick={() => void discard()}>Discard</button>
          </footer>
        </>
      )}
    </section>
  );
}

function formatStepDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
  const seconds = ms / 1_000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

const PAST_TENSE_PREFIX: Array<[string, string]> = [
  ["Reading ", "Read "],
  ["Writing ", "Wrote "],
  ["Listing ", "Listed "],
  ["Searching ", "Searched "],
  ["Saving ", "Saved "],
  ["Running ", "Ran "],
  ["Checking ", "Checked "],
  ["Drafting ", "Drafted "],
  ["Revising ", "Revised "],
  ["Posting ", "Posted "],
  ["Creating ", "Created "],
  ["Using ", "Used "],
  ["Working on ", "Worked on "],
];

function completedStepLabel(label: string): string {
  const clean = label.replace(/…$/, "");
  for (const [present, past] of PAST_TENSE_PREFIX) {
    if (clean.startsWith(present)) return `${past}${clean.slice(present.length)}`;
  }
  return clean;
}

function splitThinking(raw: string): { heading: string; body: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { heading: "", body: "" };
  const lines = trimmed.split(/\r?\n/);
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  const firstLine = (firstIndex >= 0 ? lines[firstIndex]! : trimmed).trim();
  const rest = firstIndex >= 0 ? lines.slice(firstIndex + 1).join("\n").trim() : "";
  const stripped = firstLine.replace(/^#+\s*/, "").replace(/^\*\*(.+?)\*\*$/, "$1").trim();
  if (!rest && stripped.length > 110) {
    return { heading: `${stripped.slice(0, 109).trimEnd()}…`, body: trimmed };
  }
  return { heading: stripped || firstLine, body: rest };
}

const STEP_REF_RE = /\[\[((?:thread|post|source|excerpt|result|question|claim|evidence|proposal|rel|objective):[1-9]\d*(?:#[a-z][a-z0-9_-]{0,63})?)\]\]/g;

function StepLabel({ text, projectId }: { text: string; projectId: number }) {
  if (!text.includes("[[")) return <>{text}</>;
  const parts: Array<string | { address: string }> = [];
  let last = 0;
  for (const match of text.matchAll(STEP_REF_RE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push(text.slice(last, index));
    parts.push({ address: match[1]! });
    last = index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  if (parts.length === 1 && typeof parts[0] === "string") return <>{text}</>;
  return (
    <>
      {parts.map((part, index) => (typeof part === "string"
        ? <span key={index}>{part}</span>
        : <Reference key={index} address={part.address} projectId={projectId} />))}
    </>
  );
}

function StepList({ steps, projectId }: { steps: readonly ChatStep[]; projectId: number }) {
  return (
    <ol className="scribe-steps">
      {steps.map((step) => {
        if (step.kind === "note") {
          return (
            <li key={step.id} className="scribe-step scribe-step-note">
              <Markdown text={step.text} />
            </li>
          );
        }
        if (step.kind === "thinking") {
          const { heading, body } = splitThinking(step.text);
          if (!heading) return null;
          return (
            <li key={step.id} className="scribe-step scribe-step-thinking">
              {body ? (
                <details className="scribe-thinking-details">
                  <summary>
                    <span className="scribe-trace-caret" aria-hidden="true">{icons.caret}</span>
                    <span>{heading}</span>
                  </summary>
                  <div className="scribe-thinking-body"><Markdown text={body} /></div>
                </details>
              ) : (
                <div className="scribe-thinking-line">{heading}</div>
              )}
            </li>
          );
        }
        const duration = step.status === "running" ? null : formatStepDuration(step.durationMs);
        const label = step.status === "running" ? step.label : completedStepLabel(step.label);
        return (
          <li key={step.id} className={`scribe-step scribe-step-tool ${step.status}`}>
            <div className="scribe-step-line">
              <span className="scribe-step-mark" aria-hidden="true">
                {step.status === "running" ? <i className="step-pulse" /> : step.status === "error" ? icons.close : icons.check}
              </span>
              <span className="scribe-step-label"><StepLabel text={label} projectId={projectId} /></span>
              {duration ? <span className="scribe-step-time">{duration}</span> : null}
            </div>
            {step.status === "error" && step.error ? (
              <div className="scribe-step-error">{step.error}</div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function StepTrace({ steps, projectId }: { steps: readonly ChatStep[]; projectId: number }) {
  if (!steps.length) return null;
  const toolSteps = steps.filter((step): step is Extract<ChatStep, { kind: "tool" }> => step.kind === "tool");
  const errorCount = toolSteps.filter((step) => step.status === "error").length;
  const totalMs = toolSteps.reduce((sum, step) => sum + (step.durationMs ?? 0), 0);
  const duration = totalMs > 0 ? formatStepDuration(totalMs) : null;
  const title = toolSteps.length
    ? plural(toolSteps.length, "step")
    : steps.every((step) => step.kind === "thinking") ? "Thought" : plural(steps.length, "step");
  return (
    <details className="scribe-trace">
      <summary>
        <span className="scribe-trace-caret" aria-hidden="true">{icons.caret}</span>
        <span>{title}</span>
        {errorCount ? <span className="scribe-trace-errors">· {plural(errorCount, "error")}</span> : null}
        {duration ? <span className="scribe-trace-time">· {duration}</span> : null}
      </summary>
      <StepList steps={steps} projectId={projectId} />
    </details>
  );
}

function LiveReply({ live, since, fallbackLabel, stopping, canStop, onStop, projectId }: {
  live: LiveStream | undefined;
  since: number | string;
  fallbackLabel: string | null;
  stopping: boolean;
  canStop: boolean;
  onStop(): void;
  projectId: number;
}) {
  const steps = live?.steps ?? [];
  const thinking = live?.thinking ?? "";
  const text = live?.text ?? "";
  const hasRunningTool = steps.some((step) => step.kind === "tool" && step.status === "running");
  const liveThought = splitThinking(thinking);
  const activityLabel = !steps.length && !thinking && !text && !hasRunningTool ? (live?.activity?.label ?? fallbackLabel) : null;
  return (
    <article className="msg scribe live" role="status" aria-live="polite">
      <div className="msg-who">
        {icons.quill} Scribe
        <Dots />
        <span className="muted"><Timer since={since} /></span>
        <button
          type="button"
          className="link scribe-stop"
          disabled={stopping || !canStop}
          onClick={onStop}
        >
          {stopping ? "Stopping…" : "Stop"}
        </button>
      </div>
      {steps.length ? <StepList steps={steps} projectId={projectId} /> : null}
      {liveThought.heading ? (
        <div className="scribe-live-thinking">
          <div className="scribe-live-status">
            <span className="scribe-step-mark" aria-hidden="true"><i className="step-pulse" /></span>
            <span>{liveThought.heading}</span>
          </div>
          {liveThought.body ? <div className="scribe-thinking-body"><Markdown text={liveThought.body} /></div> : null}
        </div>
      ) : activityLabel ? (
        <div className="scribe-live-status">
          <span className="scribe-step-mark" aria-hidden="true"><i className="step-pulse" /></span>
          <span className="muted"><StepLabel text={activityLabel} projectId={projectId} /></span>
        </div>
      ) : null}
      {text ? (
        <div className="scribe-live-text">
          <Markdown text={text} />
        </div>
      ) : null}
    </article>
  );
}

const Message = memo(function Message({ message, drafts, objectiveDrafts, projectId, innerRef }: {
  message: ChatMessage;
  drafts: ForumDraft[];
  objectiveDrafts: ObjectiveDraft[];
  projectId: number;
  innerRef?: (element: HTMLDivElement | null) => void;
}) {
  if (message.role === "system") return <div className="chat-note">{message.body}</div>;
  if (message.role === "user") {
    return (
      <div className="msg mine" ref={innerRef}>
        <Markdown text={message.body} />
      </div>
    );
  }
  return (
    <article className="msg scribe">
      <div className="msg-who">{icons.quill} Scribe <span className="muted"><Time at={message.createdAt} /></span></div>
      {message.steps?.length ? <StepTrace steps={message.steps} projectId={projectId} /> : null}
      <Markdown text={message.body} />
      {objectiveDrafts.map((draft) => (
        <InlineObjectiveDraft key={draft.id} draft={draft} projectId={projectId} />
      ))}
      <div className="msg-actions">
        <button type="button" className="link" onClick={() => void copyText(message.body)}>Copy</button>
        {drafts.map((draft) => (
          <a key={draft.id} href={`#${forumDraftPath(projectId, draft)}`} onClick={(event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            revealForumDraft();
            document.getElementById(`forum-draft-${draft.id}`)?.scrollIntoView({ block: "center" });
          }}>{draft.title ? `View draft: ${draft.title}` : "View reply draft"}</a>
        ))}
      </div>
    </article>
  );
});

function AnchorBar({ projectId, address, onClear }: { projectId: number; address: string; onClear?: () => void }) {
  const preview = usePreview(projectId, address);
  const kind = address.slice(0, address.indexOf(":"));
  return (
    <div className="chat-anchor small">
      <span className="muted">About</span>
      <KindIcon kind={kind} />
      <a href={addressLink(projectId, address)} data-ref={address}>{address}</a>
      <span className="chat-anchor-title">{preview.data ? plainLine(preview.data.heading, 80) : ""}</span>
      {onClear ? <button type="button" className="icon-button tiny" title="Make this a general conversation" aria-label="Remove the anchor" onClick={onClear}>{icons.close}</button> : null}
    </div>
  );
}

function suggestionsFor(page: string | undefined, anchor: string | null, workspaceAccess: boolean): string[] {
  if (anchor) return [`Summarize the discussion in [[${anchor}]] so far.`, `Which claims in [[${anchor}]] still lack evidence?`, `Draft a reply for [[${anchor}]] that `];
  if (page === "pages" && workspaceAccess) return ["Create a Page that ", "Help me change a Page that "];
  return ["What has this project been discussing lately?", "Find what the forum says about ", "Draft a new thread about "];
}

// ---------------------------------------------------------------------------------------------- one conversation

function ConversationView({ selected, conversation, agents }: { selected: number | "new"; conversation: Conversation | undefined; agents: AgentRecord[] }) {
  const { projectId, project, isOwner, canEditWorkspace } = useProject();
  const route = useRoute();
  const state = chat.use();
  const ownerModel = scribeModel.use();
  const model: ScribeModel = isOwner ? ownerModel : {
    provider: project.scribeProvider ?? "",
    model: project.scribeModel ?? "",
    thinkingLevel: project.scribeThinkingLevel,
  };
  const draftKey = `${projectId}:${selected}`;
  const [text, setText] = useState(() => unsent.get(draftKey) ?? "");
  const [stopping, setStopping] = useState(false);
  const messages = useMessages(projectId, conversation?.id ?? null);
  const pending = conversation ? state.pending[conversation.id] : undefined;
  const live = conversation ? state.live[conversation.id] : undefined;
  const running = Boolean(pending) || conversation?.status === "running";
  const failure = conversation ? state.failures[conversation.id] : undefined;
  const anchor = conversation ? conversation.anchor : state.anchors[projectId] ?? null;
  const sentNonce = conversation ? state.sentNonce[conversation.id] ?? 0 : 0;
  const log = useRef<HTMLDivElement>(null);
  const lastUserRef = useRef<HTMLDivElement | null>(null);
  const didInitialScroll = useRef(false);
  const handledSentNonce = useRef(running ? 0 : sentNonce);
  const followMode = useRef<"none" | "ceiling" | "tail">(pending || running ? "ceiling" : "none");
  const programmaticScroll = useRef(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const input = useAutoGrow(text);
  const list = messages.data ?? [];
  const waitingToShow = Boolean(pending?.body && list.length <= pending.base);
  const settledLive = Boolean(live?.doneMessageId && list.some((message) => message.id === live.doneMessageId));
  const showLive = running || Boolean(live && !settledLive);
  const hasUserTail = list.length > 0 && list[list.length - 1]?.role === "user";
  const setLastUserEl = useCallback((element: HTMLDivElement | null) => {
    lastUserRef.current = element;
  }, []);

  let lastUserIndex = -1;
  if (!waitingToShow) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index]?.role === "user") {
        lastUserIndex = index;
        break;
      }
    }
  }

  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);

  // Connect to the live SSE trace whenever a conversation is running (including after reload or switching chats).
  useEffect(() => {
    if (conversation && running) connectScribeStream(projectId, conversation.id);
  }, [projectId, conversation?.id, running]);

  // Clear finished live stream once the persisted reply is in the message list (or the run ended without a message).
  useEffect(() => {
    if (!conversation || !live) return;
    if (settledLive || (!running && !live.doneMessageId)) {
      clearLiveStream(conversation.id);
    }
  }, [conversation?.id, live, settledLive, running]);

  const write = (next: string) => {
    setText(next);
    if (next) unsent.set(draftKey, next);
    else unsent.delete(draftKey);
  };

  // The list of conversations says when this one has changed; its messages are fetched again only then.
  const stamp = conversation ? `${conversation.messageCount}:${conversation.status}` : "";
  useEffect(() => {
    if (conversation) invalidate(keys.messages(projectId, conversation.id));
  }, [stamp, projectId, conversation?.id]);

  // Follow new output downward from the bottom without jumping the user's message to the top of a blank window,
  // and stop auto-scrolling the moment the user's own prompt reaches the top edge of the viewport.
  useLayoutEffect(() => {
    const logEl = log.current;
    if (!logEl) return;
    const padTop = Number.parseFloat(window.getComputedStyle(logEl).paddingTop) || 16;
    const maxScrollTop = Math.max(0, logEl.scrollHeight - logEl.clientHeight);
    const userEl = lastUserRef.current;

    const applyScrollTop = (target: number) => {
      const clamped = Math.max(0, Math.min(target, maxScrollTop));
      if (Math.abs(logEl.scrollTop - clamped) > 0.5) {
        programmaticScroll.current = true;
        logEl.scrollTop = clamped;
      }
      setShowScrollDown(logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight > 64);
    };

    if (sentNonce > handledSentNonce.current && (userEl || list.length > 0)) {
      handledSentNonce.current = sentNonce;
      didInitialScroll.current = true;
      followMode.current = "ceiling";
      const ceiling = userEl ? Math.max(0, userEl.offsetTop - padTop) : maxScrollTop;
      applyScrollTop(Math.min(maxScrollTop, ceiling));
      return;
    }

    if (!didInitialScroll.current && (list.length > 0 || waitingToShow)) {
      didInitialScroll.current = true;
      if (running) followMode.current = "ceiling";
      const ceiling = userEl ? Math.max(0, userEl.offsetTop - padTop) : maxScrollTop;
      applyScrollTop(Math.min(maxScrollTop, ceiling));
      return;
    }

    if (followMode.current === "tail") {
      applyScrollTop(maxScrollTop);
    } else if (followMode.current === "ceiling") {
      const ceiling = userEl ? Math.max(0, userEl.offsetTop - padTop) : maxScrollTop;
      applyScrollTop(Math.min(maxScrollTop, ceiling));
    } else {
      setShowScrollDown(logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight > 64);
    }
  }, [list, live, running, showLive, waitingToShow, failure, sentNonce]);

  const jumpToBottom = () => {
    const logEl = log.current;
    if (!logEl) return;
    followMode.current = running ? "tail" : "none";
    programmaticScroll.current = true;
    logEl.scrollTo({ top: logEl.scrollHeight, behavior: "smooth" });
    setShowScrollDown(false);
  };

  useEffect(() => {
    const timer = window.setTimeout(() => input.current?.focus({ preventScroll: true }), 30);
    return () => window.clearTimeout(timer);
  }, [input]);

  // Text handed over from elsewhere joins what is being typed.
  useEffect(() => {
    if (state.prefill?.projectId !== projectId) return;
    const handed = state.prefill.text;
    takePrefill();
    setText((current) => {
      const next = current.trim() ? `${current.trimEnd()}\n${handed}` : handed;
      unsent.set(draftKey, next);
      return next;
    });
    window.setTimeout(() => {
      const element = input.current;
      if (!element) return;
      element.focus();
      element.selectionStart = element.selectionEnd = element.value.length;
    }, 30);
  }, [state.prefill, projectId, draftKey, input]);

  const ready = modelIsSet(model);
  const send = () => {
    const body = text.trim();
    if (!body || running) return;
    if (!ready) return flash(isOwner ? "Choose the Scribe's model first (the chip under the message box)." : "The owner has not configured the Scribe's model yet.");
    write("");
    sendToScribe(projectId, selected, body, list.length, model).catch((error: unknown) => {
      flash(describeError(error));
      write(body);
    });
  };

  const drafts = useForumDrafts(projectId);
  const objectiveDrafts = useObjectiveDrafts(projectId, isOwner);
  const canRetry = Boolean(conversation && !running && (hasUserTail || failure?.body));

  return (
    <div className="chat">
      {anchor ? <AnchorBar projectId={projectId} address={anchor} onClear={conversation ? undefined : () => selectChat(projectId, "new", null)} /> : null}
      <div className="chat-log-wrap">
        <div
          className="chat-log"
          ref={log}
          onScroll={(event) => {
            const element = event.currentTarget;
            const below = element.scrollHeight - element.scrollTop - element.clientHeight;
            setShowScrollDown(below > 64);
            if (programmaticScroll.current) {
              programmaticScroll.current = false;
              return;
            }
            if (below < 32 && running) followMode.current = "tail";
            else followMode.current = "none";
          }}
        >
          {!list.length && !waitingToShow && !messages.loading ? (
            <div className="chat-intro">
              <span className="chat-intro-mark">{icons.quill}</span>
              <h3>Ask the Scribe</h3>
              <p>{canEditWorkspace
                ? "It reads this project's forum and sources, drafts posts for you to publish, and creates and edits Pages with you. This conversation is private to you."
                : "It reads this project's forum and sources, researches the web, and drafts posts for you to publish. This conversation is private to you."}</p>
              <div className="chat-starters">
                {suggestionsFor(route.segments[1], anchor, canEditWorkspace).map((starter) => (
                  <button type="button" key={starter} onClick={() => (write(starter), input.current?.focus())}>{starter.trimEnd()}{starter.endsWith(" ") ? "…" : ""}</button>
                ))}
              </div>
            </div>
          ) : null}
          {list.map((message, index) => (
            <Message
              key={message.id}
              message={message}
              drafts={(drafts.data ?? []).filter((draft) => draft.messageId === message.id)}
              objectiveDrafts={(objectiveDrafts.data ?? []).filter((draft) => draft.messageId === message.id)}
              projectId={projectId}
              innerRef={index === lastUserIndex ? setLastUserEl : undefined}
            />
          ))}
          {waitingToShow && pending ? <div className="msg mine sending" ref={setLastUserEl}><Markdown text={pending.body} /></div> : null}
          {showLive ? (
            <LiveReply
              live={live}
              since={live?.startedAt ?? pending?.startedAt ?? conversation?.updatedAt ?? Date.now()}
              fallbackLabel={conversation?.activity?.label ?? null}
              stopping={stopping}
              canStop={Boolean(conversation)}
              projectId={projectId}
              onStop={() => {
                if (!conversation) return;
                setStopping(true);
                void stopScribe(projectId, conversation.id).catch((error: unknown) => {
                  setStopping(false);
                  flash(describeError(error));
                });
              }}
            />
          ) : null}
          {failure ? (
            <div className="chat-error" role="alert">
              <span><b>The Scribe could not reply.</b> {failure.message}</span>
              <div className="chat-error-actions">
                {canRetry ? (
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      if (!conversation) return;
                      if (!ready) return flash(isOwner ? "Choose the Scribe's model first (the chip under the message box)." : "The owner has not configured the Scribe's model yet.");
                      retryScribe(projectId, conversation.id, list.length, hasUserTail, model);
                    }}
                  >
                    Retry
                  </button>
                ) : null}
                <button type="button" className="link" onClick={() => conversation && dismissFailure(conversation.id)}>Dismiss</button>
              </div>
            </div>
          ) : null}
        </div>
        {showScrollDown ? (
          <button
            type="button"
            className="chat-jump-bottom"
            onClick={jumpToBottom}
            title="Jump to bottom"
            aria-label="Jump to bottom"
          >
            {icons.chevron}
          </button>
        ) : null}
      </div>

      <form className="chat-composer" onSubmit={(event) => (event.preventDefault(), send())}>
        <SmartTextarea
          textareaRef={input}
          rows={1}
          value={text}
          onValue={write}
          placeholder={running ? "The Scribe is replying. Write your next message…" : list.length ? "Reply to the Scribe…" : canEditWorkspace ? "Ask about the forum, or describe a Page to build…" : "Ask about the forum, a source, or a draft…"}
          aria-label="Message the Scribe"
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
        />
        <div className="chat-composer-foot">
          {isOwner ? (
            <Popover
              label="The Scribe's model"
              align="left"
              className="above model-popover"
              button={({ open, toggle }) => (
                <button type="button" className={`model-chip ${ready ? "" : "unset"} ${open ? "on" : ""}`} aria-expanded={open} onClick={toggle} title="The model this reply is asked with">
                  {ready ? <>{model.provider}/<b>{model.model}</b>{model.thinkingLevel !== "off" ? ` · ${model.thinkingLevel}` : ""}</> : "Choose a model"}
                  {icons.chevron}
                </button>
              )}
            >
              {() => <ModelForm model={model} agents={agents} />}
            </Popover>
          ) : (
            <span className={`model-chip ${ready ? "" : "unset"}`} title="The owner-configured model used for member Scribes">
              {ready ? <>{model.provider}/<b>{model.model}</b>{model.thinkingLevel !== "off" ? ` · ${model.thinkingLevel}` : ""}</> : "Scribe not configured"}
            </span>
          )}
          <span className="muted small chat-hint">Enter sends · Shift+Enter for a new line</span>
          <button type="submit" className="primary" disabled={!text.trim() || running} title={running ? "The Scribe is still replying" : "Send (Enter)"}>Send</button>
        </div>
      </form>
    </div>
  );
}

/** Until a model has been chosen for the Scribe, the first configured agent's is offered. */
export function useScribeModelDefault(agents: AgentRecord[] | undefined, enabled = true): void {
  const model = scribeModel.use();
  useEffect(() => {
    // A chosen provider with no model is the normal state between changing provider and choosing its model.
    // Default only a completely untouched selection, or this effect immediately undoes the provider change.
    if (!enabled || !scribeModelNeedsDefault(model)) return;
    const profile = agents?.find((agent) => agent.profile && !agent.disabledAt)?.profile;
    if (profile) setScribeModel({ provider: profile.provider, model: profile.model, thinkingLevel: profile.thinkingLevel });
  }, [agents, model, enabled]);
}

// ---------------------------------------------------------------------------------------------- the panel

export function ScribeChat() {
  const { projectId, isOwner } = useProject();
  const conversations = useConversations(projectId, true);
  const agents = useAgents(projectId, isOwner);
  const state = chat.use();
  const expanded = dock.use().scribeExpanded;
  const list = conversations.data;

  // A stored choice that no longer exists (another database, a different person) falls back to a new conversation.
  const stored = state.selected[projectId];
  const selected: number | "new" = stored === undefined
    ? list?.[0]?.id ?? "new"
    : stored !== "new" && list && !list.some((conversation) => conversation.id === stored) ? "new" : stored;
  const conversation = typeof selected === "number" ? list?.find((each) => each.id === selected) : undefined;

  useScribeModelDefault(agents.data, isOwner);

  // Looking at a conversation is reading it.
  useEffect(() => {
    if (typeof selected === "number" && state.unread[selected]) selectChat(projectId, selected);
  }, [selected, state.unread, projectId]);

  const unread = Object.values(state.unread).filter((project) => project === projectId).length;
  return (
    <PanelFrame
      label="The Scribe"
      title={<>{icons.quill} Scribe</>}
      onClose={hideScribe}
      sub={
        <Popover
          label="Conversations"
          align="left"
          className="chat-switcher"
          button={({ open, toggle }) => (
            <button type="button" className={`chat-title ${open ? "on" : ""}`} aria-expanded={open} onClick={toggle} title="Your conversations with the Scribe">
              <span>{titleOf(conversation)}</span>
              {unread ? <span className="count-badge">{unread}</span> : null}
              {icons.chevron}
            </button>
          )}
        >
          {(close) => (
            <>
              <button type="button" className="chat-new" onClick={() => (selectChat(projectId, "new", null), close())}>{icons.plus} New conversation</button>
              {list?.length ? (
                <ul className="chat-list">
                  {list.map((each) => (
                    <li key={each.id}>
                      <button type="button" className={each.id === selected ? "current" : ""} onClick={() => (selectChat(projectId, each.id), close())}>
                        <span className="chat-list-title">
                          {state.unread[each.id] ? <i className="mark-dot unread inline" /> : null}
                          {titleOf(each)}
                        </span>
                        <span className="chat-list-meta">
                          {each.status === "running" || state.pending[each.id] ? <><Dots /> replying · </> : null}
                          <Time at={each.updatedAt} /> · {plural(each.messageCount, "message")}
                          {each.anchor ? <> · <KindIcon kind={each.anchor.slice(0, each.anchor.indexOf(":"))} /> {each.anchor}</> : null}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <p className="muted small chat-list-empty">No conversations yet.</p>}
            </>
          )}
        </Popover>
      }
      actions={
        <>
          <button
            type="button"
            className={`icon-button ${expanded ? "on" : ""}`}
            title={expanded ? "Restore compact size" : "Expand Scribe"}
            aria-label={expanded ? "Restore compact size" : "Expand Scribe"}
            aria-pressed={expanded}
            onClick={toggleScribeExpanded}
          >
            {icons.expand}
          </button>
          <button type="button" className="icon-button" title="New conversation" aria-label="New conversation" onClick={() => selectChat(projectId, "new", null)}>{icons.plus}</button>
        </>
      }
    >
      {list === undefined && conversations.loading
        ? <div className="chat"><div className="chat-log" /></div>
        : <ConversationView key={`${projectId}:${selected}`} selected={selected} conversation={conversation} agents={agents.data ?? []} />}
      {conversations.error && !list ? <p className="chat-error">{describeError(conversations.error)}</p> : null}
    </PanelFrame>
  );
}
