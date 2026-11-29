import { useEffect, useState } from "react";

import "../styles/workspace.css";

import {
  api,
  type ModelApiKeyProvider, type ServiceAccessStatus, type ResetPreview, type SandboxStatus,
} from "../lib/api.ts";
import { bytes, describeError, plural } from "../lib/format.ts";
import { invalidate, useQuery } from "../lib/query.ts";
import { navigate, path, useRoute } from "../lib/router.ts";
import { Badge, ConfirmButton, flash, flashFailure, icons, Loading, Modal, Popover, Switch } from "../components/ui.tsx";
import { useProject } from "../state/project.tsx";
import { keys, useModelApiKeys, useSandbox, useServiceAccess, useUsage } from "../state/queries.ts";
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
      navigate(path(projectId, "settings"), { replace: true });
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


export function PagesSettings() {
  const { projectId } = useProject();
  const sandbox = useSandbox(projectId, true, true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const route = useRoute();
  const file = route.query.get("file");
  const [files, setFiles] = useState(false);
  const running = sandbox.data?.state === "running";
  const enabled = sandbox.data?.pagesEnabled ?? true;
  const [diagnostics, setDiagnostics] = useState(false);
  const build = useQuery(diagnostics && running ? `p${projectId}/ws/build-status` : null,
    () => api<{ buildNumber: number; building: boolean; error: string | null }>(`/projects/${projectId}/workspace/build-status`));

  const change = async (next: boolean) => {
    setBusy(true);
    setError("");
    try {
      await api(`/projects/${projectId}/sandbox/${next ? "start" : "stop"}`, { method: "POST" });
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      invalidate(keys.workspace(projectId));
      invalidate(keys.serviceAccess(projectId));
      await sandbox.refetch();
      setBusy(false);
    }
  };
  const openFile = (name?: string) => navigate(path(projectId, "settings") + (name ? "?file=" + encodeURIComponent(name) : ""), { replace: true });
  return <section>
    <h2>Pages</h2>
    <p className="muted small">Enabled projects start their sandbox when a member opens Pages. Disabling Pages stops the sandbox and keeps its files.</p>
    <div className="ws-bar">
      <Switch checked={enabled} disabled={busy || !sandbox.data} label="Enable project Pages" onChange={change}>Enable Pages</Switch>
      {sandbox.data && <span>Sandbox {sandbox.data.state}</span>}
      {enabled && !running && <button type="button" disabled={busy} onClick={() => void change(true)}>Start now</button>}
      {running && <button type="button" onClick={() => { setFiles(!(files || file)); openFile(); }}>Files</button>}
      <Controls status={sandbox.data} />
    </div>
    {running && <details onToggle={event => setDiagnostics(event.currentTarget.open)}>
      <summary>Build diagnostics</summary>
      {build.error ? <p>{describeError(build.error)}</p> : build.data ? <>
        <p>{build.data.building ? "Building" : `Build ${build.data.buildNumber}`}{build.data.error ? " failed" : ""}</p>
        {build.data.error && <pre>{build.data.error}</pre>}
      </> : <Loading />}
      <button type="button" onClick={() => void build.refetch()}>Refresh</button>
    </details>}
    {(error || sandbox.error) && <p role="alert">{error || describeError(sandbox.error)}</p>}
    {sandbox.data && !sandbox.data.imageAvailable && <p>Build the sandbox image with <code>pnpm sandbox:build</code>.</p>}
    {running && (files || file) && <div className="ws-body settings-files"><FilesPanel shown file={file} scribeBusy={false} onOpenFile={openFile} onCloseFile={() => { setFiles(true); openFile(); }} onClose={() => { setFiles(false); openFile(); }} /></div>}
  </section>;
}
