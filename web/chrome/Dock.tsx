// The side Inspector dock beside a thread (proposals and results). Scribe floats independently in ScribeOverlay.tsx.

import { lazy, Suspense, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

import { Loading } from "../components/ui.tsx";
import {
  closeDockView, dock, dockShowing, setDockWidth, type DockContext,
} from "../state/dock.ts";

const Inspector = lazy(() => import("./Inspector.tsx"));

export function Dock({ context }: { context: DockContext }) {
  const state = dock.use();
  const showing = dockShowing(state, context);
  const view = context === "workspace" ? null : state.view;
  const element = useRef<HTMLElement>(null);

  useEffect(() => {
    document.body.classList.toggle("dock-open", Boolean(showing));
    return () => document.body.classList.remove("dock-open");
  }, [showing]);

  if (!showing || !view) return null;

  const drag = (event: ReactPointerEvent) => {
    event.preventDefault();
    const aside = element.current;
    if (!aside) return;
    let width = aside.offsetWidth;
    const move = (pointer: PointerEvent) => {
      width = Math.max(340, Math.min(window.innerWidth - pointer.clientX, window.innerWidth - 420));
      aside.style.width = `${width}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      setDockWidth(width);
    };
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <aside
      className="dock"
      ref={element}
      style={state.width ? { width: state.width } : undefined}
      aria-label="Side panel"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.currentTarget.querySelector(".popover")) return;
        closeDockView();
      }}
    >
      <div className="dock-resize" onPointerDown={drag} onDoubleClick={() => setDockWidth(null)} title="Drag to resize; double-click to reset" />
      <Suspense fallback={<Loading />}><Inspector view={view} /></Suspense>
    </aside>
  );
}
