import { useEffect, useRef, useState } from "react";

import { api, type ForumDraft, type Subforum } from "../lib/api.ts";
import { invalidate, setQueryData } from "../lib/query.ts";
import { forumDraftPath, link, navigate, path, useRoute } from "../lib/router.ts";
import { useProject } from "../state/project.tsx";
import { keys, useForumDrafts, useSubforums } from "../state/queries.ts";
import { selectChat } from "../state/scribe.ts";
import { showScribe } from "../state/dock.ts";
import { Markdown } from "./Markdown.tsx";
import { SmartTextarea } from "./SmartTextarea.tsx";
import { Avatar, ConfirmButton, Failure, flash, flashFailure, icons, Time, Who } from "./ui.tsx";

type Citations = ReadonlyMap<string, { sourceAddress: string; sourceTitle: string }>;

function DraftPost({ draft, selected, subforums, excerptSources }: {
  draft: ForumDraft; selected: boolean; subforums: Subforum[]; excerptSources?: Citations;
}) {
  const { projectId, user } = useProject();
  const article = useRef<HTMLElement>(null);
  const [edit, setEdit] = useState<(ForumDraft & { tagText: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const endpoint = `/projects/${projectId}/drafts/${draft.id}`;
  const thread = draft.threadId === null;
  const subforum = subforums.find((item) => item.id === draft.subforumId);
  useEffect(() => {
    if (selected) article.current?.scrollIntoView({ block: "center" });
  }, [selected]);

  async function save() {
    if (!edit || busy) return;
    const tags = [...new Set(edit.tagText.split(",").map((tag) => tag.trim()).filter(Boolean))];
    const fields = thread ? { title: edit.title!.trim(), tags, subforumId: edit.subforumId } : {};
    const body = edit.body.trim();
    setBusy(true);
    try {
      await api(endpoint, { method: "PATCH", json: { ...fields, body, revision: edit.revision } });
      setQueryData<ForumDraft[]>(keys.drafts(projectId), (list) => list?.map((row) =>
        row.id === draft.id ? { ...row, ...fields, body, revision: edit.revision + 1 } : row));
      setEdit(null);
    } catch (error) {
      flashFailure(error);
    } finally {
      invalidate(keys.drafts(projectId));
      setBusy(false);
    }
  }

  async function publish() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await api<{ threadId: number; post: string }>(`${endpoint}/publish`, { method: "POST", json: { revision: draft.revision } });
      setQueryData<ForumDraft[]>(keys.drafts(projectId), (list) => list?.filter((row) => row.id !== draft.id));
      invalidate(keys.threadsPrefix(projectId));
      invalidate(keys.subforums(projectId));
      invalidate(keys.turns(projectId));
      invalidate(keys.projects);
      navigate(`${path(projectId, "t", result.threadId)}?at=${encodeURIComponent(result.post)}`, { replace: true });
    } catch (error) {
      flashFailure(error);
      invalidate(keys.drafts(projectId));
    } finally {
      setBusy(false);
    }
  }

  async function discard() {
    if (busy) return;
    setBusy(true);
    try {
      await api(endpoint, { method: "DELETE", json: { revision: draft.revision } });
      setQueryData<ForumDraft[]>(keys.drafts(projectId), (list) => list?.filter((row) => row.id !== draft.id));
      invalidate(keys.drafts(projectId));
      flash("Draft discarded", "ok");
    } catch (error) {
      flashFailure(error);
      invalidate(keys.drafts(projectId));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article id={`forum-draft-${draft.id}`} ref={article} className="post forum-draft" aria-label={thread ? "Thread draft" : "Reply draft"}>
      <header>
        <strong className="draft-label">Draft</strong>
        <Avatar handle={user.handle} size="small" /><Who handle={user.handle} kind={user.kind} />
        <span className="muted"><Time at={draft.createdAt} /></span>
        {thread && subforum ? <span className="muted">{subforum.name}</span> : null}
        {draft.replyTo ? <a className="reply-to muted" href={`${link(projectId, "t", draft.threadId!)}?at=${encodeURIComponent(draft.replyTo)}`} data-ref={draft.replyTo}>{icons.reply} {draft.replyTo}</a> : null}
      </header>
      {edit ? (
        <form className="form draft-editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          {thread ? <>
            <label>Title<input autoFocus required maxLength={240} value={edit.title ?? ""} onChange={(event) => setEdit({ ...edit, title: event.target.value })} /></label>
            <label>Subforum<select value={edit.subforumId ?? ""} onChange={(event) => setEdit({ ...edit, subforumId: Number(event.target.value) })}>
              {subforums.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <label>Tags (comma-separated)<input value={edit.tagText} onChange={(event) => setEdit({ ...edit, tagText: event.target.value })} /></label>
          </> : null}
          <label>{thread ? "Opening post" : "Reply"}<SmartTextarea required autoFocus={!thread} rows={5} maxLength={100_000} value={edit.body} onValue={(body) => setEdit({ ...edit, body })} /></label>
          <div className="row">
            <button type="submit" className="primary" disabled={busy || !edit.body.trim() || (thread && !edit.title?.trim())}>Save draft</button>
            <button type="button" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </form>
      ) : <>
        {thread ? <div className="thread-head">
          <h2>{draft.title}</h2>
          {draft.tags.length ? <div className="chips">{draft.tags.map((tag) => <span key={tag} className="chip">{tag}</span>)}</div> : null}
        </div> : null}
        <Markdown text={draft.body} excerptSources={excerptSources} />
        <footer>
          <button className="primary" type="button" disabled={busy} onClick={() => void publish()}>Publish</button>
          <button type="button" disabled={busy} onClick={() => setEdit({ ...draft, tagText: draft.tags.join(", ") })}>Edit</button>
          <button type="button" className="link" disabled={busy} onClick={() => {
            navigate(forumDraftPath(projectId, draft));
            selectChat(projectId, draft.conversationId);
            showScribe();
          }}>Revise with Scribe</button>
          <ConfirmButton label="Discard" confirm="Click again to discard" disabled={busy} onConfirm={() => void discard()} />
        </footer>
      </>}
    </article>
  );
}

export function ForumDrafts({ threadId, excerptSources }: { threadId: number | null; excerptSources?: Citations }) {
  const { projectId } = useProject();
  const drafts = useForumDrafts(projectId);
  const subforums = useSubforums(projectId);
  const selected = Number(useRoute().query.get("draft"));
  if (drafts.error && !drafts.data) return <Failure error={drafts.error} />;
  return drafts.data?.filter((draft) => draft.threadId === threadId).map((draft) => (
    <DraftPost key={draft.id} draft={draft} selected={selected === draft.id} subforums={subforums.data ?? []} excerptSources={excerptSources} />
  ));
}
