export interface PublishResultInput {
  /** Target proposal or thread address, e.g. "proposal:123" or "thread:12". */
  target: `proposal:${number}` | `thread:${number}`;
  /** Non-empty JSON object of named outputs (1–64 lowercase keys). */
  outputs: Record<string, unknown>;
  /** Optional unique submission ID matching /^[a-z0-9][a-z0-9_-]{0,63}$/. */
  id?: string;
  /** Optional Page directory slugs associated with producing this result. */
  pages?: string[];
  /** Optional reusable module directory names associated with producing this result. */
  modules?: string[];
  /** Optional override for workspace root (defaults to AUTOFORUM_WORKSPACE_ROOT or /workspace). */
  workspaceRoot?: string;
}

export interface PublishResultReceipt {
  submissionId: string;
  path: string;
}

export function publishResult(input: PublishResultInput): Promise<PublishResultReceipt>;
