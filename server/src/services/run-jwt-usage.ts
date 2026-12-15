// Only observe live local dispatches. Never store the token or infer authority
// from this process-local signal.
const pending = new Set<string>();

export function observeRunJwt(runId: string) {
  pending.add(runId);
  return {
    used: () => !pending.has(runId),
    dispose: () => pending.delete(runId),
  };
}

export function recordRunJwtUse(runId: string) {
  pending.delete(runId);
}

export function isPaperclipAuthFailure(code: string | null | undefined) {
  return code === "paperclip_auth_unavailable" || code === "paperclip_auth_failed";
}
