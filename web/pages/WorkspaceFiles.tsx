// The Workspace's files: a panel on the left of the stage that the page makes room for, as the dock does on the
// right. Its tree reads one folder at a time, when that folder is opened, so no workspace is too large to browse. A
// file chosen in the tree opens beside it, read-only and with its syntax coloured, while the page it belongs to
// keeps running next to it.
//
// Nothing here is modal. The page stays usable, and the panel closes from its own button, from the bar's Files
// button, or with Escape while the keyboard is inside it (a key pressed inside the page's frame never reaches the
// app, so Escape cannot be promised from there).

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { ApiError, type WorkspaceEntry } from "../lib/api.ts";
import { bytes, describeError } from "../lib/format.ts";
import { invalidate } from "../lib/query.ts";
import { remembered } from "../lib/store.ts";
import { FileView } from "../components/FileView.tsx";
import { icons } from "../components/ui.tsx";
import { useProject } from "../state/project.tsx";
import { keys, useDirectory } from "../state/queries.ts";
import { askScribe } from "../state/scribe.ts";

const WIDTH_KEY = "autoforum.workspace.source.width";
/** The narrowest the source may be dragged, and the least the page beside it is left with, in pixels. */
const SOURCE_MINIMUM = 280;
const PAGE_MINIMUM = 192;
/** How often an open folder is read again while the Scribe works. Each read is a command run inside the sandbox,
 *  so the more folders are open, the longer each one waits: about one read a second in all. */
const WATCH_MS = 5_000;
const WATCH_PER_FOLDER_MS = 1_000;

const NONE: ReadonlySet<string> = new Set();

const ancestors = (path: string) => {
  const parts = path.split("/");
  return parts.slice(1).map((_part, index) => parts.slice(0, index + 1).join("/"));
};

/** What arrived in a folder since it was last read, so what the Scribe has just written is easy to spot. */
function useNewcomers(entries: WorkspaceEntry[] | undefined): ReadonlySet<string> {
  const known = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState(NONE);
  useEffect(() => {
    if (!entries) return;
    const paths = new Set(entries.map((entry) => entry.path));
    const before = known.current;
    known.current = paths;
    if (!before) return;
    const added = [...paths].filter((each) => !before.has(each));
    if (!added.length || added.length > 200) return;
    setFresh(new Set(added));
    const timer = window.setTimeout(() => setFresh(NONE), 3_500);
    return () => window.clearTimeout(timer);
  }, [entries]);
  return fresh;
}

function folderProblem(error: Error): string {
  const code = error instanceof ApiError ? error.code : error.message;
  return /ENOENT|no such file/i.test(code) ? "This folder is no longer there." : describeError(error);
}

interface TreeState {
  open: ReadonlySet<string>;
  active: string | null;
  every: number | null;
  toggle(path: string): void;
  openFile(path: string): void;
}

/** One folder's rows. A folder inside it is read only once it has been opened. */
function Folder({ path, depth, tree }: { path: string; depth: number; tree: TreeState }) {
  const { projectId } = useProject();
  const listing = useDirectory(projectId, path, tree.every);
  const fresh = useNewcomers(listing.data);
  const note = { paddingLeft: `${depth * 0.8 + (depth ? 1.55 : 0.8)}rem` };

  if (!listing.data) {
    return listing.error
      ? <p className="tree-note error-text small" style={note} role="alert">{folderProblem(listing.error)}</p>
      : <p className="tree-note muted small" style={note}>Loading…</p>;
  }
  if (!listing.data.length) return <p className="tree-note muted small" style={note}>{depth ? "Empty" : "The workspace is empty."}</p>;

  const entries = [...listing.data].sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
  return (
    <>
      {entries.map((entry) => entry.kind === "directory" ? (
        <div key={entry.path}>
          <button
            type="button"
            className={`tree-row dir ${entry.name.startsWith(".") ? "quiet" : ""} ${fresh.has(entry.path) ? "fresh" : ""}`}
            style={{ paddingLeft: `${depth * 0.8 + 0.5}rem` }}
            aria-expanded={tree.open.has(entry.path)}
            onClick={() => tree.toggle(entry.path)}
          >
            <span className={`tree-caret ${tree.open.has(entry.path) ? "open" : ""}`}>{icons.caret}</span>{entry.name}
          </button>
          {tree.open.has(entry.path) ? <Folder path={entry.path} depth={depth + 1} tree={tree} /> : null}
        </div>
      ) : (
        <button
          type="button"
          key={entry.path}
          className={`tree-row ${tree.active === entry.path ? "active" : ""} ${fresh.has(entry.path) ? "fresh" : ""} ${entry.name.startsWith(".") || entry.kind !== "regular" ? "quiet" : ""}`}
          style={{ paddingLeft: `${depth * 0.8 + 1.55}rem` }}
          title={`${entry.path}${entry.size === null ? "" : ` · ${bytes(entry.size)}`}`}
          aria-current={tree.active === entry.path ? "true" : undefined}
          disabled={entry.kind !== "regular"}
          onClick={() => tree.openFile(entry.path)}
        >
          {entry.name}
        </button>
      ))}
    </>
  );
}

export function FilesPanel({ shown, file, scribeBusy, onOpenFile, onCloseFile, onClose }: {
  shown: boolean;
  /** The file being read beside the tree, if any. */
  file: string | null;
  scribeBusy: boolean;
  onOpenFile(path: string): void;
  onCloseFile(): void;
  onClose(): void;
}) {
  const { projectId } = useProject();
  // Which folders are open outlives the panel being closed, so it comes back as it was left.
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(["pages", "modules"]));
  const [width, setWidth] = useState(() => remembered.read<number | null>(WIDTH_KEY, null));
  const source = useRef<HTMLElement>(null);

  // A file that is being read is shown in the tree, wherever it was opened from.
  useEffect(() => {
    if (!file) return;
    setOpen((current) => {
      const next = new Set(current);
      for (const folder of ancestors(file)) next.add(folder);
      return next.size === current.size ? current : next;
    });
  }, [file]);

  if (!shown) return null;

  const tree: TreeState = {
    open,
    active: file,
    every: scribeBusy ? Math.max(WATCH_MS, open.size * WATCH_PER_FOLDER_MS) : null,
    toggle: (folder) => setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(folder)) next.add(folder);
      return next;
    }),
    openFile: onOpenFile,
  };

  const keep = (next: number | null) => {
    remembered.write(WIDTH_KEY, next);
    setWidth(next);
  };
  const drag = (event: ReactPointerEvent) => {
    event.preventDefault();
    const pane = source.current;
    const body = pane?.closest(".ws-body");
    if (!pane || !body) return;
    const left = pane.getBoundingClientRect().left;
    const most = Math.max(SOURCE_MINIMUM, body.getBoundingClientRect().right - PAGE_MINIMUM - left);
    let next = pane.offsetWidth;
    const move = (pointer: PointerEvent) => {
      next = Math.round(Math.max(SOURCE_MINIMUM, Math.min(pointer.clientX - left, most)));
      pane.style.width = `${next}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      keep(next);
    };
    // The same class the dock's edge sets: the page's frame must not swallow the pointer while it is dragged across.
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <aside
      id="workspace-files"
      className={`ws-files ${file ? "reading" : ""}`}
      aria-label="Workspace files"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) onClose();
      }}
    >
      <div className="ws-files-tree">
        <header className="ws-files-head">
          <span><strong>Files</strong><small>read-only</small></span>
          <span className="row">
            <button type="button" className="icon-button tiny" title="Read the files again" aria-label="Read the files again" onClick={() => invalidate(keys.workspace(projectId))}>{icons.refresh}</button>
            <button type="button" className="icon-button tiny" title="Close files" aria-label="Close files" onClick={onClose}>{icons.close}</button>
          </span>
        </header>
        <div className="ws-files-rows">
          <Folder path="" depth={0} tree={tree} />
        </div>
      </div>
      {file ? (
        <section className="ws-files-source" ref={source} style={width ? { width } : undefined} aria-label={file}>
          <FileView
            key={file}
            path={file}
            refreshEvery={scribeBusy ? WATCH_MS : null}
            onClose={onCloseFile}
            extra={<button type="button" className="link" title="Ask the Scribe for a change to this file" onClick={() => askScribe(projectId, { text: `In \`${file}\`: ` })}>{icons.quill} Ask the Scribe</button>}
          />
          <div className="ws-files-resize" onPointerDown={drag} onDoubleClick={() => keep(null)} title="Drag to resize; double-click to reset" />
        </section>
      ) : null}
    </aside>
  );
}
