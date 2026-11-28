// The Workspace: the project's shared sandbox. One slim bar says the sandbox's state and holds the
// lifecycle and supporting controls; the image-owned workspace shell is the canvas, drawn from the same design
// system as this app (sandbox/workspace-shell/). Source files remain available in an on-demand drawer. The Scribe's
// chat is docked on the right for members allowed to edit, so asking for a change and watching
// it land happen side by side.
//
//   #/<project>/workspace              the image-owned workspace shell
//   #/<project>/workspace?file=<path>  one file

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import "../styles/workspace.css";

import {
  api, ApiError,
  type ModelApiKeyProvider, type ServiceAccessStatus, type ResetPreview, type SandboxStatus, type WorkspaceEntry,
} from "../lib/api.ts";
import { bytes, describeError, plural } from "../lib/format.ts";
import { invalidate } from "../lib/query.ts";
import { navigate, path, useRoute } from "../lib/router.ts";
import { FileView, startSandbox, WorkspaceShell } from "../components/FileView.tsx";
import { Badge, ConfirmButton, Empty, flash, flashFailure, icons, Loading, Modal, Popover, Switch } from "../components/ui.tsx";
import { useProject } from "../state/project.tsx";
import { keys, useConversations, useModelApiKeys, useSandbox, useServiceAccess, useTree, useUsage } from "../state/queries.ts";
import { askScribe, chat } from "../state/scribe.ts";

interface TreeNode {
  entry: WorkspaceEntry;
  children: TreeNode[];
}

function buildTree(entries: WorkspaceEntry[]): TreeNode[] {
  const nodes = new Map<string, TreeNode>(entries.map((entry) => [entry.path, { entry, children: [] }]));
  const roots: TreeNode[] = [];
  for (const node of nodes.values()) {
    const cut = node.entry.path.lastIndexOf("/");
    const parent = cut < 0 ? undefined : nodes.get(node.entry.path.slice(0, cut));
    (parent ? parent.children : roots).push(node);
  }
  const order = (list: TreeNode[]) => {
    list.sort((a, b) => Number(b.entry.kind === "directory") - Number(a.entry.kind === "directory") || a.entry.name.localeCompare(b.entry.name));
    for (const node of list) order(node.children);
  };
  order(roots);
  return roots;
}

function Tree({ nodes, depth, open, toggle, active, fresh, onOpen }: {
  nodes: TreeNode[]; depth: number; open: ReadonlySet<string>; toggle(path: string): void; active: string | null; fresh: ReadonlySet<string>; onOpen(path: string): void;
}) {
  return (
    <>
      {nodes.map(({ entry, children }) => entry.kind === "directory" ? (
        <div key={entry.path}>
          <button type="button" className={`tree-row dir ${entry.name.startsWith(".") ? "quiet" : ""}`} style={{ paddingLeft: `${depth * 0.8 + 0.5}rem` }} aria-expanded={open.has(entry.path)} onClick={() => toggle(entry.path)}>
            <span className={`tree-caret ${open.has(entry.path) ? "open" : ""}`}>{icons.caret}</span>{entry.name}
          </button>
          {open.has(entry.path) ? <Tree nodes={children} depth={depth + 1} open={open} toggle={toggle} active={active} fresh={fresh} onOpen={onOpen} /> : null}
        </div>
      ) : (
        <button
          type="button"
          key={entry.path}
          className={`tree-row ${active === entry.path ? "active" : ""} ${fresh.has(entry.path) ? "fresh" : ""} ${entry.name.startsWith(".") || entry.kind !== "regular" ? "quiet" : ""}`}
          style={{ paddingLeft: `${depth * 0.8 + 1.55}rem` }}
          title={`${entry.path}${entry.size === null ? "" : ` · ${bytes(entry.size)}`}`}
          disabled={entry.kind !== "regular"}
          onClick={() => onOpen(entry.path)}
        >
          {entry.name}
        </button>
      ))}
    </>
  );
}

function ResetDialog({ onClose }: { onClose(): void }) {
  const { projectId, project } = useProject();
  const [preview, setPreview] = useState<ResetPreview | null>(null);
  const [error, setError] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<ResetPreview>(`/projects/${projectId}/sandbox/reset-preview`).then(setPreview, (caught: unknown) => setError(describeError(caught)));
  }, [projectId]);
  const reset = () => {
    setBusy(true);
    api(`/projects/${projectId}/sandbox`, { method: "DELETE", json: { confirmation: "RESET" } }).then(() => {
      invalidate(keys.sandbox(projectId));
      invalidate(keys.workspace(projectId));
      flash("The sandbox was reset", "ok");
      navigate(path(projectId, "workspace"), { replace: true });
      onClose();
    }, flashFailure).finally(() => setBusy(false));
  };
  return (
    <Modal title="Reset the sandbox" onClose={onClose}>
      <p>This permanently removes <b>{project.name}</b>'s workspace: every file, its Git history, installed packages, and caches. Results already imported into the forum stay.</p>
      {error ? <p className="error-text">{error}</p> : !preview ? <Loading label="Checking what would be lost…" /> : (
        <>
          <h4>Uncommitted changes</h4>
          {preview.dirty.length ? <pre className="reset-list">{preview.dirty.join("\n")}</pre> : <p className="muted small">None: the Git tree is clean.</p>}
          <h4>Commits that will be removed</h4>
          {preview.commits.length ? <pre className="reset-list">{preview.commits.join("\n")}</pre> : <p className="muted small">None.</p>}
        </>
      )}
      <form className="form reset-form" onSubmit={(event) => (event.preventDefault(), typed === "RESET" && reset())}>
        <label>Type RESET to confirm <input value={typed} onChange={(event) => setTyped(event.target.value)} autoFocus spellCheck={false} autoComplete="off" /></label>
        <div className="row">
          <button type="submit" className="danger" disabled={typed !== "RESET" || busy}>{busy ? "Resetting…" : "Reset the sandbox"}</button>
          <button type="button" className="link" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}

type ServiceDraft = Omit<ServiceAccessStatus, "grantedUntil">;
type ServiceBusy = Record<string, string>;

function grantIsActive(service: ServiceAccessStatus | undefined, now: number): boolean {
  return Boolean(service?.grantedUntil && Date.parse(service.grantedUntil) > now);
}

function grantCountdown(expiresAt: string | null | undefined, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt ?? "") - now) / 1_000));
  if (seconds >= 3_600) {
    return `${Math.floor(seconds / 3_600)}:${String(Math.floor((seconds % 3_600) / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  }
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const emptyServiceDraft = (): ServiceDraft => ({
  name: "",
  upstream: "",
  baseUrlEnv: "",
  credentialEnv: "",
  authHeader: "Authorization",
  authPrefix: "Bearer ",
});

function ServiceAccessMenu({ running }: { running: boolean }) {
  const { projectId } = useProject();
  const access = useServiceAccess(projectId, running);
  const modelKeys = useModelApiKeys(running);
  const [draft, setDraft] = useState<ServiceDraft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [credential, setCredential] = useState("");
  const [busy, setBusy] = useState<ServiceBusy>({});
  const [clock, setClock] = useState(Date.now());
  const services = access.data?.services ?? [];
  const modelProviders = (modelKeys.data ?? []).filter((provider) => (
    Boolean(provider.sandboxService && provider.configured)
    || services.some((service) => service.credentialSource?.provider === provider.id)
  ));
  const otherServices = services.filter((service) => !service.credentialSource);
  const grantSchedule = services.flatMap((service) => service.grantedUntil ? [service.grantedUntil] : []).join("|");
  useEffect(() => {
    setClock(Date.now());
    if (!grantSchedule) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [grantSchedule]);
  const activeServices = services.filter((service) => grantIsActive(service, clock));
  const active = activeServices.length;
  const nextExpiry = activeServices.reduce<string | null>((soonest, service) => (
    !soonest || Date.parse(service.grantedUntil!) < Date.parse(soonest) ? service.grantedUntil : soonest
  ), null);
  const busyCount = Object.keys(busy).length;
  const markBusy = (name: string, label: string | null) => setBusy((current) => {
    if (label) return { ...current, [name]: label };
    const next = { ...current };
    delete next[name];
    return next;
  });
  const refresh = () => access.refetch();
  const closeForm = () => {
    setDraft(null);
    setEditing(null);
    setCredential("");
  };
  const edit = (service: ServiceAccessStatus) => {
    setDraft({
      name: service.name,
      upstream: service.upstream,
      baseUrlEnv: service.baseUrlEnv,
      credentialEnv: service.credentialEnv,
      authHeader: service.authHeader,
      authPrefix: service.authPrefix,
    });
    setEditing(service.name);
    setCredential("");
  };
  const save = () => {
    if (!draft) return;
    const name = draft.name;
    const entered = credential.trim();
    markBusy(name, "Saving...");
    api(`/projects/${projectId}/service-access/${encodeURIComponent(name)}`, {
      method: "PUT",
      json: { service: draft, ...(entered ? { credential: entered } : {}) },
    }).then(async () => {
      closeForm();
      await refresh();
      flash(`${name} service saved`, "ok");
    }, flashFailure).finally(() => markBusy(name, null));
  };
  const allow = (name: string) => {
    markBusy(name, "Starting...");
    api(`/projects/${projectId}/service-access/${encodeURIComponent(name)}/grant`, { method: "PUT", json: { enabled: true } })
      .then(async () => {
        await refresh();
        flash(`${name} has service access for one hour`, "ok");
      }, flashFailure)
      .finally(() => markBusy(name, null));
  };
  const allowModel = (provider: ModelApiKeyProvider) => {
    const service = provider.sandboxService;
    if (!service) return;
    markBusy(service.name, "Starting...");
    api(`/projects/${projectId}/service-access/${encodeURIComponent(service.name)}`, {
      method: "PUT",
      json: { modelProvider: provider.id },
    }).then(() => api(
      `/projects/${projectId}/service-access/${encodeURIComponent(service.name)}/grant`,
      { method: "PUT", json: { enabled: true } },
    )).then(async () => {
      await refresh();
      flash(`${provider.name} model access is available for one hour`, "ok");
    }, flashFailure).finally(() => markBusy(service.name, null));
  };
  const revoke = (name: string) => {
    markBusy(name, "Stopping...");
    api(`/projects/${projectId}/service-access/${encodeURIComponent(name)}/grant`, { method: "PUT", json: { enabled: false } })
      .then(async () => {
        await refresh();
        flash(`${name} service access stopped`, "ok");
      }, flashFailure)
      .finally(() => markBusy(name, null));
  };
  const extend = (name: string) => {
    markBusy(name, "Extending...");
    api(`/projects/${projectId}/service-access/${encodeURIComponent(name)}/grant/extend`, { method: "POST" })
      .then(async () => {
        await refresh();
        flash(`${name} service access extended by one hour`, "ok");
      }, flashFailure)
      .finally(() => markBusy(name, null));
  };

  if (!running || (!access.data && !access.error)) return null;
  return (
    <Popover
      label="Service access"
      className="service-access-popover"
      button={({ open, toggle }) => (
        <button
          type="button"
          className={`small ws-tool service-access-trigger ${open ? "on" : ""} ${active ? "active" : ""}`}
          aria-expanded={open}
          onClick={toggle}
          title={active ? `${active} active; next grant expires in ${grantCountdown(nextExpiry, clock)}` : "Authenticated service access for sandbox code"}
        >
          <span className="service-access-bolt">{icons.bolt}</span> Services
          {active ? <span className="service-access-countdown">{active > 1 ? `${active} / ` : ""}{grantCountdown(nextExpiry, clock)}</span> : null}
          {busyCount ? <span className="service-access-spinner" aria-label={`${busyCount} service changes in progress`} /> : null}
        </button>
      )}
    >
      {() => (
        <>
          <div className="service-access-title row">
            <strong>Service access</strong>
            <span className="row">
              {active ? <Badge tone="good">{active} active</Badge> : <Badge tone="quiet">off</Badge>}
              {!draft ? <button type="button" className="link small" onClick={() => setDraft(emptyServiceDraft())}>Add service</button> : null}
            </span>
          </div>
          <p className="muted small service-access-intro">Keys stay on this host. Each switch grants one hour; extend adds another hour.</p>
          {access.error ? <p className="error-text small">{describeError(access.error)}</p> : null}
          {modelKeys.error ? <p className="error-text small">{describeError(modelKeys.error)}</p> : null}
          {modelProviders.length ? (
            <section className="service-access-group">
              <h4>Model APIs</h4>
              <div className="service-access-services">
                {modelProviders.map((provider) => {
                  const linked = services.find((candidate) => candidate.credentialSource?.provider === provider.id);
                  const service = provider.sandboxService ?? linked!;
                  const enabled = grantIsActive(linked, clock);
                  const keyAvailable = Boolean(provider.sandboxService && provider.configured);
                  const changing = busy[service.name];
                  return (
                    <section className="service-access-service" key={provider.id}>
                      <header>
                        <span>
                          <strong>{provider.name}</strong>
                          <small title={service.upstream}><code>{service.baseUrlEnv}</code></small>
                        </span>
                        <span className="service-access-switch-line">
                          <span className={`service-access-state ${changing ? "working" : ""}`} aria-live="polite">
                            {changing ? <><span className="service-access-spinner" />{changing}</> : enabled
                              ? grantCountdown(linked!.grantedUntil, clock)
                              : keyAvailable ? "Off" : "API key needed"}
                          </span>
                          <Switch
                            checked={enabled}
                            label={`${enabled ? "Disable" : "Enable"} ${provider.name} model access`}
                            disabled={Boolean(changing) || (!keyAvailable && !enabled)}
                            title={enabled ? "Stop access now" : keyAvailable ? "Allow access for one hour" : "Configure an API key in Settings first"}
                            onChange={(on) => on ? linked ? allow(linked.name) : allowModel(provider) : linked && revoke(linked.name)}
                          />
                        </span>
                      </header>
                      <div className="service-access-service-footer">
                        <span className="service-access-meta"><code>{service.credentialEnv}</code></span>
                        {enabled ? <button type="button" className="link small" disabled={Boolean(changing)} onClick={() => extend(linked!.name)}>Extend +1h</button> : null}
                      </div>
                    </section>
                  );
                })}
              </div>
            </section>
          ) : null}
          {draft ? (
            <form className="service-access-config" autoComplete="off" onSubmit={(event) => (event.preventDefault(), save())}>
              <label>Name
                <input required disabled={Boolean(editing)} pattern="[a-z][a-z0-9-]{0,63}" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="openrouter" />
              </label>
              <label className="wide">HTTPS upstream
                <input required type="url" value={draft.upstream} onChange={(event) => setDraft({ ...draft, upstream: event.target.value })} placeholder="https://api.example.com/v1" />
              </label>
              <label>Base URL variable
                <input required spellCheck={false} pattern="[A-Z_][A-Z0-9_]{0,127}" value={draft.baseUrlEnv} onChange={(event) => setDraft({ ...draft, baseUrlEnv: event.target.value })} placeholder="EXAMPLE_BASE_URL" />
              </label>
              <label>Credential variable
                <input required spellCheck={false} pattern="[A-Z_][A-Z0-9_]{0,127}" value={draft.credentialEnv} onChange={(event) => setDraft({ ...draft, credentialEnv: event.target.value })} placeholder="EXAMPLE_API_KEY" />
              </label>
              <label>Credential header
                <input required spellCheck={false} value={draft.authHeader} onChange={(event) => setDraft({ ...draft, authHeader: event.target.value })} />
              </label>
              <label>Credential prefix
                <input spellCheck={false} value={draft.authPrefix} onChange={(event) => setDraft({ ...draft, authPrefix: event.target.value })} placeholder="Bearer " />
              </label>
              <label className="wide">Credential
                <input
                  required={!editing}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={credential}
                  onChange={(event) => setCredential(event.target.value)}
                  placeholder={editing ? "Leave blank to keep the saved credential" : "Credential"}
                />
              </label>
              <div className="wide row service-access-form-actions">
                <button type="submit" className="small" disabled={Boolean(busy[draft.name]) || (!editing && !credential.trim())}>{busy[draft.name] ?? "Save service"}</button>
                <button type="button" className="link small" onClick={closeForm}>Cancel</button>
              </div>
            </form>
          ) : null}
          {modelProviders.length && (otherServices.length || draft) ? <h4 className="service-access-subhead">Other services</h4> : null}
          <div className="service-access-services">
            {!modelProviders.length && !otherServices.length && !draft ? <p className="muted small">No authenticated services are configured for this project.</p> : null}
            {otherServices.map((service) => {
              const enabled = grantIsActive(service, clock);
              const changing = busy[service.name];
              return (
                <section className="service-access-service" key={service.name}>
                  <header>
                    <span><strong>{service.name}</strong><small title={service.upstream}><code>{service.baseUrlEnv}</code></small></span>
                    <span className="service-access-switch-line">
                      <span className={`service-access-state ${changing ? "working" : ""}`} aria-live="polite">
                        {changing ? <><span className="service-access-spinner" />{changing}</> : enabled ? grantCountdown(service.grantedUntil, clock) : "Off"}
                      </span>
                      <Switch
                        checked={enabled}
                        label={`${enabled ? "Disable" : "Enable"} ${service.name} authenticated service access`}
                        disabled={Boolean(changing)}
                        title={enabled ? "Stop access now" : "Allow access for one hour"}
                        onChange={(on) => on ? allow(service.name) : revoke(service.name)}
                      />
                    </span>
                  </header>
                  <div className="service-access-service-footer">
                    <span className="service-access-meta"><code>{service.credentialEnv}</code></span>
                    <span className="service-access-actions small">
                      {enabled ? <button type="button" className="link" disabled={Boolean(changing)} onClick={() => extend(service.name)}>Extend +1h</button> : null}
                      <button type="button" className="link" onClick={() => edit(service)}>Edit</button>
                      <ConfirmButton label="Forget service" confirm="Click again to forget it" className="link danger-link" onConfirm={() => {
                        markBusy(service.name, "Removing...");
                        api(`/projects/${projectId}/service-access/${encodeURIComponent(service.name)}`, { method: "DELETE" })
                          .then(async () => {
                            await refresh();
                            flash(`${service.name} service removed`, "ok");
                          }, flashFailure)
                          .finally(() => markBusy(service.name, null));
                      }} />
                    </span>
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}
    </Popover>
  );
}

/** A start or stop that has been asked for and not yet seen in the sandbox's state. */
type Transition = "starting" | "stopping" | null;

/** The two states the switch moves between, in words. */
const RESTING = { on: "Sandbox running", off: "Sandbox stopped" };

/** What the bar says and does about the sandbox: a dot (green when on, red when stopped), the state in words, and the
 *  switch that starts or stops it. The switch moves at once and holds there until the new state has been read. */
function SandboxSwitch({ status, failed, scribeBusy, transition, onStart, onStop }: {
  status: SandboxStatus | undefined; failed: boolean; scribeBusy: boolean; transition: Transition; onStart(): void; onStop(): void;
}) {
  const state = status?.state;
  const running = state === "running";
  const label = transition === "starting" ? "Starting…" : transition === "stopping" ? "Stopping…"
    : running ? (scribeBusy ? "The Scribe is working" : RESTING.on)
      : state === "stopped" ? RESTING.off
        : state === "absent" ? "No sandbox yet"
          : failed ? "State unknown" : "…";
  const on = transition ? transition === "starting" : running;
  const startable = Boolean(status?.imageAvailable);
  return (
    <span className="ws-state">
      <i className={`ws-state-dot ${state ?? "unknown"} ${transition || scribeBusy ? "busy" : ""}`} aria-hidden="true" />
      <span className="ws-state-label">
        <span role="status">{label}</span>
        {/* Unseen copies of the two resting states hold the label's width, so the switch does not move when thrown. */}
        <span className="ws-state-sizer" aria-hidden="true">{RESTING.on}</span>
        <span className="ws-state-sizer" aria-hidden="true">{RESTING.off}</span>
      </span>
      <Switch
        checked={on}
        label={on ? "Stop the sandbox" : "Start the sandbox"}
        title={on ? "Stop the sandbox. Its pages, files, and Git history are kept." : startable || !status ? "Start the sandbox" : "The sandbox image has not been built on this machine"}
        disabled={Boolean(transition) || !status || (!running && !startable)}
        onChange={(next) => (next ? onStart() : onStop())}
      />
    </span>
  );
}

function Controls({ status }: { status: SandboxStatus | undefined }) {
  const { projectId } = useProject();
  const running = status?.state === "running";
  const usage = useUsage(projectId, running);
  const [resetting, setResetting] = useState(false);
  return (
    <div className="ws-tools">
      {running ? <ServiceAccessMenu running /> : null}
      {status && status.state !== "absent" ? (
        <Popover
          label="Workspace controls"
          className="menu"
          button={({ open, toggle }) => (
            <button type="button" className={`small ws-tool ws-more ${open ? "on" : ""}`} aria-expanded={open} onClick={toggle} title="Workspace controls" aria-label="Workspace controls">•••</button>
          )}
        >
          {(close) => (
            <>
              {usage.data && running ? <div className="menu-note">{plural(usage.data.files, "file")} · {bytes(usage.data.bytes)} in the workspace</div> : null}
              <button type="button" className="menu-item bad" onClick={() => (close(), setResetting(true))}>Reset workspace…</button>
            </>
          )}
        </Popover>
      ) : null}
      {resetting ? <ResetDialog onClose={() => setResetting(false)} /> : null}
    </div>
  );
}

function Stopped({ status, error, starting, onStart }: { status: SandboxStatus | undefined; error: Error | null; starting: boolean; onStart(): void }) {
  if (error && !status) {
    const engine = error instanceof ApiError && error.status === 503;
    return <Empty>{engine ? "The container engine (Podman) is not reachable, so the sandbox's state is unknown." : describeError(error)}</Empty>;
  }
  if (!status) return <Loading />;
  return (
    <div className="ws-startup">
      <span className="ws-startup-mark">{icons.folder}</span>
      <p className="eyebrow">Project workspace</p>
      <h1>{status.state === "absent" ? "Start building this workspace" : "The sandbox is stopped"}</h1>
      {status.imageAvailable ? (
        <>
          <p className="muted">{status.state === "absent" ? "Starting creates a persistent project workspace where the Scribe can build pages and reusable modules." : "Its pages, files, and Git history are preserved. Start it to use them or continue working with the Scribe."}</p>
          <button type="button" className="primary" disabled={starting} onClick={onStart}>{starting ? "Starting…" : "Start workspace"}</button>
        </>
      ) : <p className="muted">The sandbox image has not been built on this machine. Run <code>pnpm sandbox:build</code>, then start it here.</p>}
    </div>
  );
}

function FilesDrawer({ shown, nodes, open, active, fresh, error, loading, onClose, onOpen, onRefresh, onToggle }: {
  shown: boolean;
  nodes: TreeNode[];
  open: ReadonlySet<string>;
  active: string | null;
  fresh: ReadonlySet<string>;
  error: Error | null;
  loading: boolean;
  onClose(): void;
  onOpen(path: string): void;
  onRefresh(): void;
  onToggle(path: string): void;
}) {
  const drawer = useRef<HTMLElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  useEffect(() => {
    if (!shown) return;
    const previous = document.activeElement as HTMLElement | null;
    const controls = () => [...(drawer.current?.querySelectorAll<HTMLElement>('button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])') ?? [])];
    controls()[0]?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") return latestClose.current();
      if (event.key !== "Tab") return;
      const focusable = controls();
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) (event.preventDefault(), last.focus());
      else if (!event.shiftKey && document.activeElement === last) (event.preventDefault(), first.focus());
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      previous?.focus();
    };
  }, [shown]);
  if (!shown) return null;
  return (
    <>
      <button type="button" className="ws-drawer-scrim" aria-label="Close workspace files" onClick={onClose} />
      <aside id="workspace-files" className="ws-files-drawer" role="dialog" aria-modal="true" aria-label="Workspace files" ref={drawer}>
        <header className="ws-drawer-head">
          <span><strong>Files</strong><small>Read-only workspace source</small></span>
          <span className="row">
            <button type="button" className="icon-button tiny" title="Refresh files" aria-label="Refresh files" onClick={onRefresh}>{icons.refresh}</button>
            <button type="button" className="icon-button" title="Close files" aria-label="Close files" onClick={onClose}>{icons.close}</button>
          </span>
        </header>
        <div className="ws-drawer-tree">
          {error && loading ? <p className="error-text small rail-empty">{describeError(error)}</p>
            : loading ? <p className="muted small rail-empty">Loading…</p>
              : nodes.length ? <Tree nodes={nodes} depth={0} open={open} toggle={onToggle} active={active} fresh={fresh} onOpen={onOpen} />
                : <p className="muted small rail-empty">The workspace is empty.</p>}
        </div>
      </aside>
    </>
  );
}

export default function Workspace() {
  const { projectId, isOwner, canEditWorkspace } = useProject();
  const route = useRoute();
  const file = canEditWorkspace ? route.query.get("file") : null;
  const conversations = useConversations(projectId, canEditWorkspace);
  const pending = chat.use().pending;
  const scribeBusy = (conversations.data ?? []).some((conversation) => conversation.status === "running" || pending[conversation.id]);
  const sandbox = useSandbox(projectId, true, true);
  const running = sandbox.data?.state === "running";
  const [filesOpen, setFilesOpen] = useState(false);
  const [transition, setTransition] = useState<Transition>(null);
  // The source tree is loaded only for the drawer; while it is open, Scribe work is watched for new files.
  const watch = scribeBusy ? 5_000 : null;
  const tree = useTree(projectId, canEditWorkspace && running && filesOpen, watch);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(["pages", "modules"]));
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const known = useRef<Set<string> | null>(null);
  const nodes = useMemo(() => buildTree(tree.data ?? []), [tree.data]);

  // Files that were not there a moment ago are marked briefly, so what the Scribe just wrote is easy to spot.
  useEffect(() => {
    if (!tree.data) return;
    const paths = new Set(tree.data.filter((entry) => entry.kind === "regular").map((entry) => entry.path));
    const before = known.current;
    known.current = paths;
    if (!before) return;
    const added = [...paths].filter((each) => !before.has(each));
    if (!added.length || added.length > 200) return;
    setFresh(new Set(added));
    setOpen((current) => {
      const next = new Set(current);
      for (const each of added) {
        const parts = each.split("/");
        for (let depth = 1; depth < parts.length; depth += 1) next.add(parts.slice(0, depth).join("/"));
      }
      return next;
    });
    const timer = window.setTimeout(() => setFresh(new Set()), 3_500);
    return () => window.clearTimeout(timer);
  }, [tree.data]);

  // Opening a file reveals it in the tree.
  useEffect(() => {
    if (!file) return;
    setOpen((current) => {
      const parts = file.split("/");
      const next = new Set(current);
      for (let depth = 1; depth < parts.length; depth += 1) next.add(parts.slice(0, depth).join("/"));
      return next.size === current.size ? current : next;
    });
  }, [file]);

  useEffect(() => {
    if (!running) setFilesOpen(false);
  }, [running]);

  const openFile = (target: string) => {
    setFilesOpen(false);
    navigate(`${path(projectId, "workspace")}?file=${encodeURIComponent(target)}`);
  };
  const toggle = (directory: string) => setOpen((current) => {
    const next = new Set(current);
    if (!next.delete(directory)) next.add(directory);
    return next;
  });

  // Starting and stopping are owned here, so the bar's switch and the stopped screen's button act as one. Either
  // way the sandbox's state is read again before the transition is let go, so the switch never flicks back between.
  const settle = () => sandbox.refetch().finally(() => setTransition(null));
  const start = () => {
    if (transition) return;
    setTransition("starting");
    void startSandbox(projectId).then(settle);
  };
  const stop = () => {
    if (transition) return;
    setTransition("stopping");
    // Only the state is asked for again: a stopped sandbox has no files to read until it is started.
    void api(`/projects/${projectId}/sandbox/stop`, { method: "POST" })
      .then(() => invalidate(keys.serviceAccess(projectId)), flashFailure)
      .then(settle);
  };

  let stage: ReactNode;
  if (!running) stage = isOwner
    ? <Stopped status={sandbox.data} error={sandbox.error} starting={transition === "starting"} onStart={start} />
    : <div className="ws-startup">
        <span className="ws-startup-mark">{icons.folder}</span>
        <p className="eyebrow">Project workspace</p>
        <h1>{sandbox.data?.state === "absent" ? "The sandbox has not been started" : "The sandbox is stopped"}</h1>
        <p className="muted">Only the project owner can start or stop the sandbox. Workspace pages open here while it is running.</p>
      </div>;
  else if (file) {
    stage = (
      <FileView
        key={file}
        path={file}
        refreshEvery={watch}
        extra={<button type="button" className="link" title="Ask the Scribe for a change to this file" onClick={() => askScribe(projectId, { text: `In \`${file}\`: ` })}>{icons.quill} Ask the Scribe</button>}
      />
    );
  } else stage = <WorkspaceShell />;

  return (
    <div className="ws">
      <h1 className="visually-hidden">Workspace</h1>
      <header className="ws-bar small">
        <div className="ws-where">
          {/* On the left, over the edge its drawer opens from. It stays in place when the sandbox is off, so the switch beside it does not move when thrown. */}
          {canEditWorkspace ? <button
              type="button"
              className={`small ws-tool ${filesOpen ? "on" : ""}`}
              aria-expanded={filesOpen}
              aria-controls="workspace-files"
              disabled={!running}
              title={running ? "The workspace's source files, read-only" : "The owner must start the sandbox before files can be browsed"}
              onClick={() => setFilesOpen((value) => !value)}
            >
              {icons.folder} Files
            </button> : null}
          {file ? <button type="button" className="link" onClick={() => navigate(path(projectId, "workspace"))}>← Workspace</button> : null}
          {isOwner ? <SandboxSwitch
              status={sandbox.data}
              failed={Boolean(sandbox.error && !sandbox.data)}
              scribeBusy={scribeBusy}
              transition={transition}
              onStart={start}
              onStop={stop}
            /> : <span className="muted">{canEditWorkspace ? "Shared workspace editor" : "Interactive workspace pages"}</span>}
        </div>
        {isOwner ? <Controls status={sandbox.data} /> : null}
        {running && scribeBusy ? <span className="ws-activity" aria-hidden="true" /> : null}
      </header>
      <div className="ws-body">
        <section className="ws-stage">{stage}</section>
        {running && canEditWorkspace ? (
          <FilesDrawer
            shown={filesOpen}
            nodes={nodes}
            open={open}
            active={file}
            fresh={fresh}
            error={tree.error}
            loading={!tree.data}
            onClose={() => setFilesOpen(false)}
            onOpen={openFile}
            onRefresh={() => invalidate(keys.workspace(projectId))}
            onToggle={toggle}
          />
        ) : null}
      </div>
    </div>
  );
}
