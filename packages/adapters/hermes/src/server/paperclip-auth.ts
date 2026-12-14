import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const runVariables = [
  "PAPERCLIP_API_URL", "PAPERCLIP_API_KEY", "PAPERCLIP_RUN_ID", "PAPERCLIP_TASK_ID",
  "PAPERCLIP_AGENT_ID", "PAPERCLIP_COMPANY_ID", "PAPERCLIP_WAKE_REASON", "PAPERCLIP_WAKE_COMMENT_ID",
];

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// Keep credentials outside the checkout, workspace snapshots and file sync.
// session.create accepts a non-secret path. session.resume keeps the original
// client_env, so a resumed turn must explicitly replace the stale path.
export async function withRunEnv<T>(
  env: Record<string, string>, resumed: boolean, spawn: (guidance: string) => Promise<T>,
): Promise<T> {
  delete env.PAPERCLIP_RUN_ENV_FILE;
  if (!env.PAPERCLIP_API_KEY) return spawn("");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-run-"));
  try {
    const file = path.join(dir, "run.env");
    const lines = runVariables.map(name => env[name] ? "export " + name + "=" + quote(env[name]) : "unset " + name);
    await fs.writeFile(file, lines.join("\n") + "\n", { mode: 0o600, flag: "wx" });
    env.PAPERCLIP_RUN_ENV_FILE = file;
    const assignment = resumed ? "PAPERCLIP_RUN_ENV_FILE=" + quote(file) + "; " : "";
    return await spawn([
      "Use a fresh terminal subshell ( ... ) for each Paperclip request. Inside it, first run:",
      'set +x; ' + assignment + 'source "$PAPERCLIP_RUN_ENV_FILE" || exit 1',
      "Never print the file or key. In that subshell use Authorization: Bearer $PAPERCLIP_API_KEY for every request and X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID for writes.",
    ].join("\n"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function paperclipAuthError(output: string, missingKey = false) {
  // Gateway SSE deltas already mask "bearer token;" as "Bearer [redacted]".
  if (/agent_jwt_run_id_mismatch|X-Paperclip-Run-Id does not match signed agent JWT|Empty bearer (?:token;|\[redacted\]) provide valid agent credentials|Agent record is missing or belongs to another company/i.test(output) ||
      /\bPaperclip(?: API)?[\t :\-]*(?:returned |error )?(?:HTTP(?:\/\d(?:\.\d)?)? )?(?:401|403)\b/i.test(output)) {
    return { errorCode: "paperclip_auth_failed", errorMessage: "Paperclip rejected the run credentials." };
  }
  if (missingKey ||
      /PAPERCLIP_(?:API_KEY|TASK_ID|API_URL|RUN_ID|RUN_ENV_FILE)[\x60'" :=]*(?:missing|parameter null or not set|unbound variable|not set|unset)\b/i.test(output) ||
      /Paperclip\s*인증\s*정보가?\s*(?:없|누락)/i.test(output)) {
    return { errorCode: "paperclip_auth_unavailable", errorMessage: "Paperclip credentials are unavailable to Hermes tools." };
  }
  return undefined;
}
