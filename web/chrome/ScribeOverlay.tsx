// Full-height Scribe overlay drawer, opened from the header's Scribe button (or Ctrl+J), plus a thumb
// button on small/mobile screens. Sits flush under the header inside .shell without resizing the page.

import { useRef, type PointerEvent as ReactPointerEvent } from "react";

import { icons } from "../components/ui.tsx";
import { dock, hideScribe, setScribeWidth, toggleScribe } from "../state/dock.ts";
import { useProject } from "../state/project.tsx";
import { useConversations } from "../state/queries.ts";
import { chat } from "../state/scribe.ts";
import { ScribeChat } from "./ScribeChat.tsx";

export function ScribeOverlay() {
  const { projectId } = useProject();
  const state = dock.use();
  const chatState = chat.use();
  const conversations = useConversations(projectId, true);
  const drawerRef = useRef<HTMLElement>(null);

  const busy = (conversations.data ?? []).some((conversation) => conversation.status === "running" || chatState.pending[conversation.id]);
  const unread = Object.values(chatState.unread).some((project) => project === projectId);

  const dragWidth = (event: ReactPointerEvent) => {
    if (state.scribeExpanded) return;
    event.preventDefault();
    const aside = drawerRef.current;
    if (!aside) return;
    let width = aside.offsetWidth;
    const move = (pointer: PointerEvent) => {
      width = Math.max(360, Math.min(window.innerWidth - pointer.clientX, window.innerWidth - 32));
      aside.style.width = `${width}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      setScribeWidth(width);
    };
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <>
      {state.scribeOpen ? (
        <aside
          ref={drawerRef}
          className={`scribe-drawer ${state.scribeExpanded ? "expanded" : ""}`}
          style={!state.scribeExpanded && state.scribeWidth ? { width: state.scribeWidth } : undefined}
          aria-label="The Scribe"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented || event.currentTarget.querySelector(".popover")) return;
            hideScribe();
          }}
        >
          {!state.scribeExpanded ? (
            <div
              className="scribe-drawer-resize"
              onPointerDown={dragWidth}
              onDoubleClick={() => setScribeWidth(null)}
              title="Drag to resize; double-click to reset"
            />
          ) : null}
          <ScribeChat />
        </aside>
      ) : (
        <button
          type="button"
          className="scribe-mobile-fab"
          aria-label="Open Scribe"
          title={`The Scribe${busy ? " · working" : unread ? " · it has replied" : ""}`}
          onClick={toggleScribe}
        >
          {icons.quill}
          {busy ? <span className="mark-dot busy" /> : unread ? <span className="mark-dot unread" /> : null}
        </button>
      )}
    </>
  );
}
