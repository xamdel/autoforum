import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Hono } from "hono";

import type { AppDatabase } from "../src/db.ts";
import { startServiceRelay } from "../src/service-access/relay.ts";
import { createServiceAccessRoutes } from "../src/service-access/routes.ts";
import { ServiceAccess, serviceSchema, type ServiceConfiguration } from "../src/service-access/services.ts";

const service: ServiceConfiguration = {
  name: "speech",
  upstream: "https://api.example.com/v1",
  baseUrlEnv: "EXAMPLE_BASE_URL",
  credentialEnv: "EXAMPLE_API_KEY",
  authHeader: "Authorization",
  authPrefix: "Bearer ",
};

const browserHeaders = {
  cookie: "autoforum_session=owner-session",
  origin: "http://app.autoforum.localhost:5173",
  "content-type": "application/json",
};

function serviceRoutes(access: ServiceAccess, synchronize: () => Promise<void>) {
  const pool = {
    async query(sql: string) {
      if (sql.includes("from browser_session s")) {
        return { rows: [{ id: 1, kind: "human", handle: "bob", is_owner: true }] };
      }
      if (sql.startsWith("update browser_session")) return { rows: [] };
      if (sql.includes("from project p join project_member")) {
        return { rows: [{ projectId: 7, publicId: "project-one" }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  return new Hono().route("/api", createServiceAccessRoutes(
    { pool } as unknown as AppDatabase,
    access,
    synchronize,
  ));
}

test("host-owned authenticated services are provider-neutral but narrowly shaped", () => {
  assert.equal(serviceSchema.parse(service).name, "speech");
  assert.throws(() => serviceSchema.parse({ ...service, upstream: "http://api.example.com" }));
  assert.throws(() => serviceSchema.parse({ ...service, upstream: "https://api.example.com:8443" }));
  assert.throws(() => serviceSchema.parse({ ...service, credentialEnv: "PATH" }));
  assert.throws(() => serviceSchema.parse({ ...service, authPrefix: "Bearer\r\nX-Evil: yes" }));
});

test("configuration supplies only relay and placeholder values to sandbox commands", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-access-"));
  const access = await ServiceAccess.open({ filename: path.join(directory, "keys.json") });
  const project = { projectId: 1, publicId: "project-one" };
  const now = Date.now();
  try {
    await access.configure(project.publicId, service, "stored-key", now);
    assert.equal(access.hasActiveGrant(project.publicId, service.name, now), false);
    assert.deepEqual(access.list(project.publicId, now), [{ ...service, grantedUntil: null }]);
    const environment = access.environment(project);
    assert.match(environment.EXAMPLE_BASE_URL ?? "", /:8083\/speech$/);
    assert.equal(environment.EXAMPLE_API_KEY, "via-autoforum-service-access");
    assert.equal(JSON.stringify(environment).includes("stored-key"), false);

    await access.grant(project.publicId, service.name, now);
    assert.equal(access.hasActiveGrant(project.publicId, service.name, now), true);
    const sidecar = access.sidecarConfiguration(project, "disposable-broker-token", "project-token");
    assert.deepEqual(sidecar.environment, environment);
    assert.equal(sidecar.projectToken, "project-token");
    assert.deepEqual(sidecar.serviceNames, ["speech"]);
    assert.equal(JSON.stringify(sidecar).includes("stored-key"), false);
    assert.deepEqual(await access.resolveGrant(project.publicId, service.name, now), {
      service,
      credential: "stored-key",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("changing a host configuration revokes its active grant", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-access-"));
  const access = await ServiceAccess.open({ filename: path.join(directory, "keys.json") });
  const project = { projectId: 1, publicId: "project-one" };
  try {
    await access.configure(project.publicId, service, "stored-key");
    await access.grant(project.publicId, service.name);
    await access.configure(project.publicId, { ...service, upstream: "https://api.example.net/v2" });
    assert.equal(access.hasActiveGrant(project.publicId, service.name), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("granting is idempotent and extending adds one hour to the current expiry", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-access-"));
  const access = await ServiceAccess.open({ filename: path.join(directory, "keys.json") });
  const now = Date.now();
  try {
    await access.configure("project-one", service, "stored-key", now);
    const granted = await access.grant("project-one", service.name, now);
    const repeated = await access.grant("project-one", service.name, now + 10_000);
    assert.equal(repeated.grantedUntil, granted.grantedUntil);

    const extended = await access.extendGrant("project-one", service.name, now + 20_000);
    assert.equal(
      Date.parse(extended.grantedUntil!),
      Date.parse(granted.grantedUntil!) + 60 * 60 * 1_000,
    );
    assert.deepEqual(
      await access.resolveGrant("project-one", service.name, Date.parse(granted.grantedUntil!) + 1),
      { service, credential: "stored-key" },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("model service grants resolve the current host API key without copying it", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-model-service-access-"));
  const filename = path.join(directory, "keys.json");
  const modelService: ServiceConfiguration = {
    name: "model-openai",
    upstream: "https://api.openai.com/v1",
    baseUrlEnv: "OPENAI_BASE_URL",
    credentialEnv: "OPENAI_API_KEY",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  };
  let currentKey: string | null = "first-model-key";
  const access = await ServiceAccess.open({
    filename,
    modelCredentials: {
      service: (provider) => provider === "openai" ? modelService : null,
      services: () => [modelService],
      resolve: async (provider) => provider === "openai" ? currentKey : null,
    },
  });
  const project = { projectId: 1, publicId: "project-one" };
  const now = Date.now();
  try {
    assert.equal(access.environment(project).OPENAI_API_KEY, "via-autoforum-service-access");
    await access.configureModelProvider(project.publicId, "openai", now);
    assert.deepEqual(access.list(project.publicId, now), [{
      ...modelService,
      credentialSource: { type: "model-api-key", provider: "openai" },
      grantedUntil: null,
    }]);
    assert.equal((await readFile(filename, "utf8")).includes("first-model-key"), false);
    assert.equal(access.environment(project).OPENAI_API_KEY, "via-autoforum-service-access");

    await access.grant(project.publicId, modelService.name, now);
    const sidecar = access.sidecarConfiguration(project, "broker", "project-token");
    assert.equal(JSON.stringify(sidecar).includes("first-model-key"), false);
    assert.deepEqual(await access.resolveGrant(project.publicId, modelService.name, now), {
      service: modelService,
      credential: "first-model-key",
    });

    currentKey = "rotated-model-key";
    assert.equal(
      (await access.resolveGrant(project.publicId, modelService.name, now))?.credential,
      "rotated-model-key",
    );
    currentKey = null;
    assert.equal(await access.resolveGrant(project.publicId, modelService.name, now), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stored credentials do not enter the stable sidecar configuration after restart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-access-"));
  const filename = path.join(directory, "keys.json");
  try {
    await writeFile(filename, JSON.stringify({
      version: 1,
      projects: {
        "project-one": {
          speech: { service, credential: "stored-key", updatedAt: new Date().toISOString() },
        },
      },
    }));
    const reopened = await ServiceAccess.open({ filename });
    const sidecar = reopened.sidecarConfiguration(
      { projectId: 1, publicId: "project-one" },
      "disposable-broker-token",
      "project-token",
    );
    assert.deepEqual(sidecar, {
      brokerToken: "disposable-broker-token",
      projectToken: "project-token",
      environment: reopened.environment({ projectId: 1, publicId: "project-one" }),
      serviceNames: ["speech"],
    });
    assert.equal(JSON.stringify(sidecar).includes("stored-key"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the host relay refuses requests without a recognized project or live grant", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-relay-"));
  const access = await ServiceAccess.open({ filename: path.join(directory, "keys.json") });
  const relay = await startServiceRelay(access);
  try {
    const response = await fetch(`${relay.localOrigin}/speech`, {
      headers: { "x-autoforum-service-project": "not-a-project" },
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "service_access_not_granted" });
    const inactive = await fetch(`${relay.localOrigin}/speech`, {
      headers: { "x-autoforum-service-project": relay.projectToken("project-one") },
    });
    assert.equal(inactive.status, 403);
    assert.deepEqual(await inactive.json(), { error: "service_access_not_granted" });
  } finally {
    await relay.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("grant, extension, and revocation routes never reconcile containers", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-routes-"));
  const access = await ServiceAccess.open({ filename: path.join(directory, "keys.json") });
  let synchronizations = 0;
  const app = serviceRoutes(access, async () => { synchronizations += 1; });
  try {
    await access.configure("project-one", service, "stored-key");
    const grant = await app.request("/api/projects/7/service-access/speech/grant", {
      method: "PUT",
      headers: browserHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(grant.status, 200);

    const extend = await app.request("/api/projects/7/service-access/speech/grant/extend", {
      method: "POST",
      headers: browserHeaders,
    });
    assert.equal(extend.status, 200);

    const revoke = await app.request("/api/projects/7/service-access/speech/grant", {
      method: "PUT",
      headers: browserHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(revoke.status, 200);
    assert.equal(synchronizations, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("only custom environment changes reconcile a running sandbox", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-config-routes-"));
  const modelService = {
    ...service,
    name: "model-openai",
    baseUrlEnv: "OPENAI_BASE_URL",
    credentialEnv: "OPENAI_API_KEY",
  };
  const access = await ServiceAccess.open({
    filename: path.join(directory, "keys.json"),
    modelCredentials: {
      service: (provider) => provider === "openai" ? modelService : null,
      services: () => [modelService],
      resolve: async () => "model-key",
    },
  });
  let synchronizations = 0;
  const app = serviceRoutes(access, async () => { synchronizations += 1; });
  try {
    const model = await app.request("/api/projects/7/service-access/model-openai", {
      method: "PUT",
      headers: browserHeaders,
      body: JSON.stringify({ modelProvider: "openai" }),
    });
    assert.equal(model.status, 200);
    assert.equal(synchronizations, 0);

    const custom = await app.request("/api/projects/7/service-access/speech", {
      method: "PUT",
      headers: browserHeaders,
      body: JSON.stringify({ service, credential: "stored-key" }),
    });
    assert.equal(custom.status, 200);
    assert.equal(synchronizations, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent service changes preserve both services", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "autoforum-service-access-"));
  const access = await ServiceAccess.open({ filename: path.join(directory, "keys.json") });
  try {
    await Promise.all([
      access.configure("project-one", service, "first-key"),
      access.configure("project-one", {
        ...service,
        name: "images",
        baseUrlEnv: "IMAGES_BASE_URL",
        credentialEnv: "IMAGES_API_KEY",
      }, "second-key"),
    ]);
    assert.deepEqual(access.list("project-one").map((saved) => saved.name), ["images", "speech"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
