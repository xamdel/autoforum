import { lazy, useEffect, useRef, useState } from "react";

import { Empty, Loading } from "../components/ui.tsx";
import { api, ApiError } from "../lib/api.ts";
import { useQuery } from "../lib/query.ts";
import { link, navigate, path, useRoute } from "../lib/router.ts";
import { useProject } from "../state/project.tsx";
import { askScribe } from "../state/scribe.ts";
import "../styles/workspace.css";
import "../styles/files.css";

const FileView = lazy(() => import("../components/FileView.tsx").then(module => ({ default: module.FileView })));

interface PageEntry {
  slug: string;
  title: string;
  description: string;
  icon: string;
}

function accessMessage(error: unknown) {
  if (error instanceof ApiError && error.code === "project_not_found") return "You no longer have access to this project’s Pages.";
  if (error instanceof ApiError && error.code === "pages_disabled") return "Pages are unavailable for this project.";
  return "Pages are temporarily unavailable.";
}

async function openPages<T>(projectId: number, action: string, signal?: AbortSignal, json?: object): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await api<T>(`/projects/${projectId}/pages/${action}`, { method: "POST", signal, json });
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "sandbox_preview_unavailable" || attempt >= 30) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

function PageView({ projectId, page, revision, editable }: { projectId: number; page: PageEntry; revision: number; editable: boolean }) {
  const [loadedRevision, setLoadedRevision] = useState(revision);
  const frame = useRef<HTMLIFrameElement>(null);
  const retry = useRef<() => Promise<boolean>>(async () => false);
  const [origin, setOrigin] = useState("");
  const [message, setMessage] = useState("");
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const viewer = crypto.randomUUID().replaceAll("-", "");
    let currentOrigin = "";
    let checking: Promise<boolean> | undefined;
    let deadline = 0;
    let timer: number | undefined;
    let pending: Promise<boolean> | undefined;

    async function authorize() {
      const grant = await openPages<{ origin: string; code: string }>(projectId, "launch", signal, { viewer });
      if (currentOrigin && grant.origin !== currentOrigin) throw new Error("Page login changed");
      const options: RequestInit = { method: "POST", credentials: "include", redirect: "error", cache: "no-store", signal };
      const exchange = await fetch(grant.origin + "/.autoforum/session", { ...options, body: grant.code });
      if (!exchange.ok) throw new Error("Page unavailable");
      const { lifetimeMs } = await exchange.json();
      const check = await fetch(grant.origin + "/.autoforum/check", options);
      if (!check.ok) throw new Error("Page unavailable");
      signal.throwIfAborted();
      currentOrigin = grant.origin;
      deadline = Date.now() + lifetimeMs - 60_000;
      setOrigin(currentOrigin);
      setMessage("");
      setDenied(false);
    }

    function refresh(): Promise<boolean> {
      if (pending) return pending;
      window.clearTimeout(timer);
      pending = authorize().then(() => true, error => {
        if (!signal.aborted) {
          setMessage(accessMessage(error));
          setDenied(error instanceof ApiError && [403, 404].includes(error.status));
        }
        return false;
      }).finally(() => {
        pending = undefined;
        if (!signal.aborted && Date.now() < deadline && !document.hidden) timer = window.setTimeout(wake, deadline - Date.now());
      });
      return pending;
    }
    function wake() {
      window.clearTimeout(timer);
      if (document.hidden) return;
      if (Date.now() >= deadline) void refresh();
      else timer = window.setTimeout(wake, deadline - Date.now());
    }
    // Check the cookie before a write as well. A gateway restart can invalidate it before its deadline.
    // Only the credential exchange is retried. Page submissions are sent once.
    function checkAccess(): Promise<boolean> {
      if (pending) return pending;
      if (checking) return checking;
      checking = fetch(currentOrigin + "/.autoforum/check", { method: "POST", credentials: "include", signal })
        .then(result => result.ok || (!document.hidden && refresh()))
        .catch(() => {
          if (!signal.aborted) setMessage("Pages are temporarily unavailable.");
          return false;
        })
        .finally(() => { checking = undefined; });
      return checking;
    }

    function receive(event: MessageEvent) {
      if (!currentOrigin || event.origin !== currentOrigin || event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === "autoforum-open-page" && navigator.userActivation.isActive) {
        const slug = event.data.slug;
        if (slug === "" || (typeof slug === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug))) {
          navigate(path(projectId, "pages", ...(slug ? [slug] : [])));
        }
      }
      if (event.data === "autoforum-page-expired" && !document.hidden) void checkAccess();
      if (event.data === "autoforum-page-access-denied") {
        setDenied(true);
        setMessage("You no longer have access to this Page.");
      }
      if (["autoforum-page-request", "autoforum-page-write"].includes(event.data) && event.ports[0]) {
        const port = event.ports[0];
        const needsRenewal = Date.now() >= deadline && !document.hidden;
        let ready = pending;
        if (!ready && needsRenewal) ready = refresh();
        if (!ready && event.data === "autoforum-page-write") ready = checkAccess();
        ready ??= Promise.resolve(Date.now() < deadline);
        void ready.then(ok => { port.postMessage(ok); port.close(); });
      }
    }
    retry.current = refresh;
    window.addEventListener("message", receive);
    window.addEventListener("pageshow", wake);
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("message", receive);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [projectId]);

  return <div className="live-view">
    {message && <div role="status" className="empty">{message} <button type="button" onClick={() => retry.current()}>Try again</button></div>}
    {editable && origin && !denied && loadedRevision !== revision &&
      <button type="button" className="small" onClick={async () => {
        if (await retry.current()) setLoadedRevision(revision);
      }}>Load updated version</button>}
    {!message && !origin && <Loading />}
    {origin && !denied && <iframe key={loadedRevision} ref={frame} title={page.title} src={origin + "/" + page.slug + "?embedded=1"} sandbox="allow-scripts allow-same-origin allow-downloads" referrerPolicy="no-referrer" />}
  </div>;
}

export default function Pages() {
  const { projectId, canEditWorkspace } = useProject();
  const route = useRoute();
  const slug = route.segments[2];
  const file = canEditWorkspace && route.query.get("file");
  const catalog = useQuery(`p${projectId}/ws/pages`, () => openPages<{ pages: PageEntry[]; revision: number }>(projectId, "catalog"), { every: slug ? null : 10_000 });
  const entries = catalog.data?.pages;
  const page = entries?.find(entry => entry.slug === slug);
  const create = () => askScribe(projectId, { fresh: true, text: page ? `Change the Page "${page.title}" (/${page.slug}) to ` : "Create a Page that " });
  if (catalog.error && (!entries || catalog.error instanceof ApiError && [403, 404].includes(catalog.error.status))) {
    return <div className="empty">{accessMessage(catalog.error)} <button type="button" onClick={() => void catalog.refetch()}>Try again</button></div>;
  }
  if (!entries) return <Loading />;
  if (file) return <div className="ws"><header className="ws-bar"><a href={link(projectId, "pages")}>Pages</a></header><FileView path={file} /></div>;
  if (slug) return <div className="ws">
    <header className="ws-bar"><a href={link(projectId, "pages")}>Pages</a><span aria-hidden="true">/</span><strong>{page?.title ?? "Page unavailable"}</strong>
      {canEditWorkspace && page && <button type="button" className="small push" onClick={create}>Edit with Scribe</button>}
    </header>
    {page ? <PageView key={page.slug} projectId={projectId} page={page} revision={catalog.data!.revision} editable={canEditWorkspace} /> : <Empty>This Page is no longer available.</Empty>}
  </div>;
  return <div className="page pages-index">
    <div className="row"><h1>Pages</h1>{canEditWorkspace && <button type="button" className="primary push" onClick={create}>Create a page</button>}</div>
    {entries.length ? <div className="pages-list">{entries.map(entry => <a key={entry.slug} className="card page-link" href={link(projectId, "pages", entry.slug)}>
      <strong>{entry.icon && <span aria-hidden="true">{entry.icon} </span>}{entry.title}</strong>{entry.description && <span className="muted">{entry.description}</span>}
    </a>)}</div> : <Empty>{canEditWorkspace ? "No pages yet. Describe what you’d like to build to Scribe." : "No pages yet. Project editors can create one with Scribe."}</Empty>}
    {catalog.error && <p role="status">{accessMessage(catalog.error)} <button type="button" onClick={() => void catalog.refetch()}>Try again</button></p>}
  </div>;
}
