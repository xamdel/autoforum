// The Workspace: the project's shared sandbox. One slim bar says the sandbox's state and holds the
// lifecycle and supporting controls; the image-owned workspace shell is the canvas, drawn from the same design
// system as this app (sandbox/workspace-shell/). Source files open in a panel on the left (WorkspaceFiles.tsx),
// beside the page rather than in place of it. The Scribe's chat is docked on the right for members allowed to
// edit, so asking for a change and watching it land happen side by side.
//
//   #/<project>/workspace              the image-owned workspace shell
//   #/<project>/workspace?file=<path>  the same, with that file's source open beside it

import { useEffect, useRef, useState, type ReactNode } from "react";

import "../styles/workspace.css";

import {
  api, ApiError,
  type ModelApiKeyProvider, type ServiceAccessStatus, type ResetPreview, type SandboxStatus,
} from "../lib/api.ts";
import { bytes, describeError, plural } from "../lib/format.ts";
import { invalidate } from "../lib/query.ts";
import { navigate, path, useRoute } from "../lib/router.ts";
import { WorkspaceLoading, WorkspaceShell } from "../components/FileView.tsx";
import { Badge, ConfirmButton, Empty, flash, flashFailure, icons, Loading, Modal, Popover, Switch } from "../components/ui.tsx";
import { useProject } from "../state/project.tsx";
import { keys, useConversations, useModelApiKeys, useSandbox, useServiceAccess, useUsage } from "../state/queries.ts";
import { chat } from "../state/scribe.ts";
import { FilesPanel } from "./WorkspaceFiles.tsx";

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

function WorkspaceActivation({ status, error, onStart }: { status: SandboxStatus | undefined; error: Error | null; onStart(): void }) {
  if (error) {
    const engine = error instanceof ApiError && error.status === 503;
    return (
      <div className="ws-startup">
        <p className="eyebrow">Workspace unavailable</p>
        <h1>We couldn't prepare the workspace</h1>
        <p className="error-text">{engine ? "The container engine (Podman) is not reachable." : describeError(error)}</p>
        <button type="button" onClick={onStart}>Try again</button>
      </div>
    );
  }
  if (!status) {
    return <WorkspaceLoading />;
  }
  return (
    <div className="ws-startup">
      <span className="ws-startup-mark">{icons.folder}</span>
      <p className="eyebrow">Project workspace</p>
      <h1>{status.state === "absent" ? "Start building this workspace" : "The sandbox is stopped"}</h1>
      {status.imageAvailable ? (
        <>
          <p className="muted">{status.state === "absent" ? "Starting creates a persistent project workspace where the Scribe can build pages and reusable modules." : "Its pages, files, and Git history are preserved. Start it to use them or continue working with the Scribe."}</p>
          <button type="button" className="primary" onClick={onStart}>Start workspace</button>
        </>
      ) : <p className="muted">The sandbox image has not been built on this machine. Run <code>pnpm sandbox:build</code>, then start it here.</p>}
    </div>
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
  const [activationError, setActivationError] = useState<Error | null>(null);
  const autoStartedProject = useRef<number | null>(null);
  const filesToggle = useRef<HTMLButtonElement>(null);
  // The files panel is open when it was asked for, or when the address names a file to read.
  const filesShown = running && canEditWorkspace && (filesOpen || Boolean(file));

  useEffect(() => {
    if (!running) setFilesOpen(false);
  }, [running]);

  // The file being read is part of the address, so it can be linked to and survives a reload. Changing it rewrites
  // the current history entry: Back leaves the Workspace instead of stepping through every file that was looked at.
  const openFile = (target: string) => {
    setFilesOpen(true);
    navigate(`${path(projectId, "workspace")}?file=${encodeURIComponent(target)}`, { replace: true });
  };
  const closeFile = () => {
    setFilesOpen(true);
    navigate(path(projectId, "workspace"), { replace: true });
  };
  const closeFiles = () => {
    setFilesOpen(false);
    if (file) navigate(path(projectId, "workspace"), { replace: true });
    // The panel's own controls go with it; the keyboard returns to the button that brings it back.
    filesToggle.current?.focus();
  };

  // Starting and stopping are owned here, so the bar's switch and the stopped screen's button act as one. Either
  // way the sandbox's state is read again before the transition is let go, so the switch never flicks back between.
  const settle = () => sandbox.refetch().finally(() => setTransition(null));
  const start = () => {
    if (transition) return;
    autoStartedProject.current = projectId;
    setActivationError(null);
    setTransition("starting");
    void api<SandboxStatus>(`/projects/${projectId}/sandbox/start`, { method: "POST" })
      .then(() => {
        invalidate(keys.sandbox(projectId));
        invalidate(keys.workspace(projectId));
        invalidate(keys.serviceAccess(projectId));
      }, (caught: unknown) => {
        setActivationError(caught instanceof Error ? caught : new Error(String(caught)));
      })
      .then(settle);
  };
  const stop = () => {
    if (transition) return;
    setTransition("stopping");
    // Only the state is asked for again: a stopped sandbox has no files to read until it is started.
    void api(`/projects/${projectId}/sandbox/stop`, { method: "POST" })
      .then(() => invalidate(keys.serviceAccess(projectId)), flashFailure)
      .then(settle);
  };

  // Visiting the Workspace is the intent to use it. Start an available owner-controlled sandbox once, and keep
  // implementation states behind one loading screen. If the owner later stops it explicitly, do not undo that.
  useEffect(() => {
    autoStartedProject.current = null;
    setActivationError(null);
  }, [projectId]);
  useEffect(() => {
    if (running) {
      autoStartedProject.current = projectId;
      return;
    }
    const status = sandbox.data;
    if (!isOwner || !status?.imageAvailable || transition || activationError || autoStartedProject.current === projectId) return;
    autoStartedProject.current = projectId;
    start();
  }, [projectId, isOwner, running, sandbox.data?.state, sandbox.data?.imageAvailable, transition, activationError]);

  const automaticallyStarting = Boolean(
    isOwner
    && !running
    && sandbox.data?.imageAvailable
    && !activationError
    && autoStartedProject.current !== projectId,
  );
  const visibleTransition = transition ?? (automaticallyStarting ? "starting" : null);

  let stage: ReactNode;
  if (visibleTransition === "starting") stage = <WorkspaceLoading />;
  else if (!running) stage = isOwner
    ? <WorkspaceActivation
        status={sandbox.data}
        error={activationError ?? (sandbox.data ? null : sandbox.error)}
        onStart={start}
      />
    : <div className="ws-startup">
        <span className="ws-startup-mark">{icons.folder}</span>
        <p className="eyebrow">Project workspace</p>
        <h1>{sandbox.data?.state === "absent" ? "The sandbox has not been started" : "The sandbox is stopped"}</h1>
        <p className="muted">Only the project owner can start or stop the sandbox. Workspace pages open here while it is running.</p>
      </div>;
  else stage = <WorkspaceShell />;

  return (
    <div className="ws">
      <h1 className="visually-hidden">Workspace</h1>
      <header className="ws-bar small">
        <div className="ws-where">
          {/* On the left, over the edge its panel opens from. It stays in place when the sandbox is off, so the switch beside it does not move when thrown. */}
          {canEditWorkspace ? <button
              type="button"
              ref={filesToggle}
              className={`small ws-tool ${filesShown ? "on" : ""}`}
              aria-expanded={filesShown}
              aria-controls="workspace-files"
              disabled={!running}
              title={running ? "The workspace's source files, read-only, beside the page" : "The owner must start the sandbox before files can be browsed"}
              onClick={() => (filesShown ? closeFiles() : setFilesOpen(true))}
            >
              {icons.folder} Files
            </button> : null}
          {isOwner ? <SandboxSwitch
              status={sandbox.data}
              failed={Boolean(sandbox.error && !sandbox.data)}
              scribeBusy={scribeBusy}
              transition={visibleTransition}
              onStart={start}
              onStop={stop}
            /> : <span className="muted">{canEditWorkspace ? "Shared workspace editor" : "Interactive workspace pages"}</span>}
        </div>
        {isOwner ? <Controls status={sandbox.data} /> : null}
        {running && scribeBusy ? <span className="ws-activity" aria-hidden="true" /> : null}
      </header>
      <div className="ws-body">
        {canEditWorkspace ? (
          <FilesPanel shown={filesShown} file={file} scribeBusy={scribeBusy} onOpenFile={openFile} onCloseFile={closeFile} onClose={closeFiles} />
        ) : null}
        <section className="ws-stage">{stage}</section>
      </div>
    </div>
  );
}
