import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const TARGET_PATTERN = /^(?:thread|proposal):[1-9]\d*$/;
const SUBMISSION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const OUTPUT_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const CODE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_OUTPUT_KEYS = 64;
const MAX_RESULT_BYTES = 1024 * 1024;

function normalizeNames(values, label) {
  if (values === undefined) return undefined;
  if (!Array.isArray(values)) throw new Error(`invalid_${label}: must be an array of directory names`);
  const unique = [];
  const seen = new Set();
  for (const raw of values) {
    if (typeof raw !== "string") throw new Error(`invalid_${label}: entries must be strings`);
    const cleaned = raw.trim().replace(/^\/+/, "");
    if (!CODE_NAME_PATTERN.test(cleaned)) throw new Error(`invalid_${label}: ${raw}`);
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      unique.push(cleaned);
    }
  }
  if (unique.length > 32) throw new Error(`invalid_${label}: at most 32 entries`);
  return unique.length ? unique : undefined;
}

function defaultSubmissionId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `res-${stamp}-${randomBytes(4).toString("hex")}`;
}

/**
 * Atomically publishes a structured result envelope to `.autoforum/results/<id>.json`.
 * Autoforum scans that directory and imports an immutable `[[result:ID]]` record.
 */
export async function publishResult({
  target,
  outputs,
  id,
  pages,
  modules,
  workspaceRoot = process.env.AUTOFORUM_WORKSPACE_ROOT ?? "/workspace",
}) {
  if (typeof target !== "string" || !TARGET_PATTERN.test(target)) {
    throw new Error("invalid_result_target: expected 'proposal:<id>' or 'thread:<id>'");
  }
  if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) {
    throw new Error("invalid_result_outputs: outputs must be a non-empty JSON object (never an array)");
  }
  const keys = Object.keys(outputs);
  if (keys.length < 1 || keys.length > MAX_OUTPUT_KEYS) {
    throw new Error(`invalid_result_outputs: outputs must have 1 to ${MAX_OUTPUT_KEYS} keys`);
  }
  for (const key of keys) {
    if (!OUTPUT_KEY_PATTERN.test(key)) {
      throw new Error(`invalid_result_output_key: ${key}`);
    }
  }

  const submissionId = id ?? defaultSubmissionId();
  if (typeof submissionId !== "string" || !SUBMISSION_ID_PATTERN.test(submissionId)) {
    throw new Error("invalid_submission_id: must match /^[a-z0-9][a-z0-9_-]{0,63}$/");
  }

  const normalizedPages = normalizeNames(pages, "pages");
  const normalizedModules = normalizeNames(modules, "modules");
  const envelope = {
    target,
    outputs,
    ...(normalizedPages ? { pages: normalizedPages } : {}),
    ...(normalizedModules ? { modules: normalizedModules } : {}),
  };

  const payload = `${JSON.stringify(envelope, null, 2)}\n`;
  if (Buffer.byteLength(payload, "utf8") > MAX_RESULT_BYTES) {
    throw new Error("result_too_large: serialized envelope exceeds 1 MiB");
  }

  const outboxDir = path.join(workspaceRoot, ".autoforum", "results");
  await mkdir(outboxDir, { recursive: true });
  const finalPath = path.join(outboxDir, `${submissionId}.json`);
  const tempPath = path.join(outboxDir, `.tmp-${submissionId}-${randomBytes(4).toString("hex")}`);
  try {
    await writeFile(tempPath, payload, { encoding: "utf8", flag: "wx" });
    await rename(tempPath, finalPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    submissionId,
    path: `.autoforum/results/${submissionId}.json`,
  };
}
