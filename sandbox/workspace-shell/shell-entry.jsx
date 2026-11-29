import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

class PageErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    console.error("Workspace page failed", error);
  }

  render() {
    if (this.state.error) {
      return <main className="page"><div className="empty error workspace-message"><h1>This Page could not be displayed.</h1></div></main>;
    }
    return this.props.children;
  }
}

// The shell's own views are built from the design system (design-system.css) plus the few .workspace-* classes in
// shell.css, the same way a project page should be.
function Home({ pages }) {
  return (
    <main className="page workspace-home">
      <p className="eyebrow">Project Pages</p>
      <h1>Pages built for this project</h1>
      <p className="lede muted">Open a page to use what has been built. Ask the Scribe in Autoforum to add a page, change one, or improve an existing tool.</p>
      {pages.length ? (
        <section className="workspace-grid" aria-label="Workspace pages">
          {pages.map((page) => (
            <a className="card workspace-card" href={`/${page.slug}`} key={page.slug}>
              <span className="workspace-card-icon" aria-hidden="true">{page.icon || "◇"}</span>
              <span><strong>{page.title}</strong><small>{page.description || "Open Page"}</small></span>
              <span className="workspace-card-arrow" aria-hidden="true">→</span>
            </a>
          ))}
        </section>
      ) : (
        <section className="empty workspace-message">
          <h1>No pages yet</h1>
          <p>Talk to the Scribe about what this project needs. New pages will appear here automatically.</p>
        </section>
      )}
    </main>
  );
}

function WorkspaceShell({ pages }) {
  const [serviceUnavailable, setServiceUnavailable] = useState(false);
  const embedded = new URLSearchParams(location.search).get("embedded") === "1";
  useEffect(() => {
    const unavailable = () => setServiceUnavailable(true);
    window.addEventListener("autoforum-service-unavailable", unavailable);
    return () => window.removeEventListener("autoforum-service-unavailable", unavailable);
  }, []);
  const slug = decodeURIComponent(location.pathname.split("/").filter(Boolean)[0] ?? "");
  const page = pages.find((candidate) => candidate.slug === slug);
  const Page = page?.component;
  function openLinkedPage(event) {
    const anchor = event.target.closest?.("a[href]");
    if (!embedded || !anchor || anchor.hasAttribute("download") || event.defaultPrevented || event.button !== 0) return;
    const url = new URL(anchor.href);
    if (url.origin !== location.origin || url.search || url.hash) return;
    const slug = url.pathname.slice(1);
    if (slug && !pages.some(entry => entry.slug === slug)) return;
    event.preventDefault();
    parent.postMessage({ type: "autoforum-open-page", slug }, "*");
  }
  return (
    <div className="workspace-shell" onClick={openLinkedPage}>
      {page && !embedded ? (
        <nav className="crumbs workspace-crumbs" aria-label="Workspace pages">
          <a href="/">Pages</a><span aria-hidden="true">›</span><span aria-current="page">{page.title}</span>
        </nav>
      ) : null}
      {serviceUnavailable && <div className="workspace-message" role="status">This feature needs a service the project owner can enable. <button onClick={() => setServiceUnavailable(false)}>Dismiss</button></div>}
      {slug && !page ? <main className="page"><div className="empty workspace-message"><h1>Page not found</h1><p>There is no workspace page at <code>/{slug}</code>.</p><a href="/">Return home</a></div></main>
        : Page ? <PageErrorBoundary><Page /></PageErrorBoundary>
          : <Home pages={pages} />}
    </div>
  );
}

export function mountWorkspace(pages) {
  createRoot(document.getElementById("root")).render(<WorkspaceShell pages={pages} />);
}
