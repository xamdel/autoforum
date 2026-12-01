// The side Inspector dock (proposals and results beside a thread) and the floating Scribe overlay.
// Keeping them independent means opening Scribe never reflows the forum and never hides an open proposal.

import { currentRoute } from "../lib/router.ts";
import { createStore, remembered } from "../lib/store.ts";

export type DockView =
  | { kind: "proposal"; address: string; threadId: number }
  | { kind: "result"; address: string; threadId: number };

export type DockContext = "workspace" | "elsewhere";

interface DockState {
  view: DockView | null;
  /** The side Inspector dock's dragged width in pixels, or null for the stylesheet default. */
  width: number | null;
  /** Whether the Scribe overlay drawer is open. */
  scribeOpen: boolean;
  /** Whether the Scribe overlay drawer is expanded to wide mode. */
  scribeExpanded: boolean;
  /** Dragged width of the Scribe drawer in pixels, or null for the stylesheet default. */
  scribeWidth: number | null;
}

const SCRIBE_OPEN_KEY = "autoforum.scribe.open";
const SCRIBE_EXPANDED_KEY = "autoforum.scribe.expanded";
const SCRIBE_WIDTH_KEY = "autoforum.scribe.width";
const WIDTH_KEY = "autoforum.dock.width";

export const dock = createStore<DockState>({
  view: null,
  width: remembered.read<number | null>(WIDTH_KEY, null),
  scribeOpen: remembered.read<boolean>(SCRIBE_OPEN_KEY, false),
  scribeExpanded: remembered.read<boolean>(SCRIBE_EXPANDED_KEY, false),
  scribeWidth: remembered.read<number | null>(SCRIBE_WIDTH_KEY, null),
});

export const dockContext = (): DockContext => (["pages", "workspace"].includes(currentRoute().segments[1] ?? "") ? "workspace" : "elsewhere");

function setScribeOpen(open: boolean): void {
  remembered.write(SCRIBE_OPEN_KEY, open);
  dock.set((state) => (state.scribeOpen === open ? state : { ...state, scribeOpen: open }));
}

/** What the side Inspector dock shows right now, or null when it is closed. */
export function dockShowing(state: DockState, context: DockContext): "view" | null {
  return context === "workspace" ? null : state.view ? "view" : null;
}

/** On small screens the floating overlay would cover the draft we just opened. */
export function revealForumDraft(): void {
  if (!window.matchMedia("(max-width: 900px)").matches) return;
  closeDockView();
  setScribeOpen(false);
}

export const showScribe = () => setScribeOpen(true);
export const hideScribe = () => setScribeOpen(false);
export const toggleScribe = () => setScribeOpen(!dock.get().scribeOpen);

export function toggleScribeExpanded(): void {
  const next = !dock.get().scribeExpanded;
  remembered.write(SCRIBE_EXPANDED_KEY, next);
  dock.set((state) => ({ ...state, scribeExpanded: next }));
}

export function setScribeWidth(width: number | null): void {
  const clamped = width === null ? null : Math.round(Math.max(360, Math.min(width, window.innerWidth - 32)));
  remembered.write(SCRIBE_WIDTH_KEY, clamped);
  dock.set((state) => ({ ...state, scribeWidth: clamped }));
}

export const closeDockView = () => dock.set((state) => (state.view ? { ...state, view: null } : state));
export const sameView = (a: DockView | null, b: DockView | null) => JSON.stringify(a) === JSON.stringify(b);

/** Opens something from a thread beside it. Opening what is already in front closes it. */
export function openDockView(view: DockView): void {
  dock.set((state) => (sameView(state.view, view) ? { ...state, view: null } : { ...state, view }));
}

export function setDockWidth(width: number | null): void {
  const clamped = width === null ? null : Math.round(Math.max(340, Math.min(width, window.innerWidth - 420)));
  remembered.write(WIDTH_KEY, clamped);
  dock.set((state) => ({ ...state, width: clamped }));
}
