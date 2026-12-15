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

const runDirPrefix = "paperclip-hermes-run-";
let cleanupStarted = false;

// A crash can bypass finally. Only unlink our expired file, never recursively
// remove a directory discovered in the shared temp root.
async function clearExpiredRunFiles(root: string) {
  if (cleanupStarted || !process.getuid) return;
  cleanupStarted = true;
  const uid = process.getuid();
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(runDirPrefix) ||
        entry.name.length !== runDirPrefix.length + 6) continue;
    const dir = path.join(root, entry.name);
    try {
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) || stat.mtimeMs >= cutoff) continue;
      const file = path.join(dir, "run.env");
      const info = await fs.lstat(file);
      if (!info.isFile() || info.uid !== uid || info.mtimeMs >= cutoff) continue;
      await fs.unlink(file);
      await fs.rmdir(dir);
    } catch {
      // Another process may already have cleaned up, or the directory contains other files.
    }
  }
}

// Keep credentials outside the checkout, workspace snapshots and file sync.
// A new session may lack client_env passthrough, and a resumed one may keep
// a stale path. Assign this turn's shell-quoted path in both cases.
export async function withRunEnv<T>(
  env: Record<string, string>, spawn: (guidance: string) => Promise<T>,
): Promise<T> {
  delete env.PAPERCLIP_RUN_ENV_FILE;
  if (!env.PAPERCLIP_API_KEY) return spawn("");
  const root = os.tmpdir();
  await clearExpiredRunFiles(root).catch(() => {}); // Cleanup must not block a new run.
  const dir = await fs.mkdtemp(path.join(root, runDirPrefix));
  try {
    const file = path.join(dir, "run.env");
    const lines = runVariables.map(name => env[name] ? "export " + name + "=" + quote(env[name]) : "unset " + name);
    await fs.writeFile(file, lines.join("\n") + "\n", { mode: 0o600, flag: "wx" });
    env.PAPERCLIP_RUN_ENV_FILE = file;
    const assignment = "PAPERCLIP_RUN_ENV_FILE=" + quote(file) + "; ";
    return await spawn([
      "Use a fresh terminal subshell ( ... ) for each Paperclip request. Inside it, first run:",
      'set +x; ' + assignment + 'source "$PAPERCLIP_RUN_ENV_FILE" || exit 1',
      "Never print the file or key. In that subshell use Authorization: Bearer $PAPERCLIP_API_KEY for every request and X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID for writes.",
    ].join("\n"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function paperclipServerAuthError(output: string) {
  // Gateway SSE deltas already mask "bearer token;" as "Bearer [redacted]".
  if (
    /agent_jwt_run_id_mismatch|X-Paperclip-Run-Id does not match signed agent JWT/i.test(output) ||
    /Empty bearer (?:token;|\[redacted\]) provide valid agent credentials/i.test(output) ||
    /Agent record is missing or belongs to another company/i.test(output) ||
    /(?:Agent token did not verify|Expired agent token); obtain fresh credentials and retry/i.test(output) ||
    /Agent (?:setup is incomplete|is terminated|is pending approval) and cannot authenticate/i.test(output) ||
    /\bPaperclip(?: API)?[\t :\-]*(?:returned |error )?(?:HTTP(?:\/\d(?:\.\d)?)? )?401\b/i.test(output)
  ) {
    return { errorCode: "paperclip_auth_failed", errorMessage: "Paperclip rejected the run credentials." };
  }
  return undefined;
}

// Only accept a diagnostic at the start of a line, optionally after a shell
// location. A command such as "unset PAPERCLIP_API_KEY" is not a diagnostic.
const shellLocation = /(?:\/[^\s:"'\x60]*\/)?(?:bash|dash|sh|zsh):(?:[ \t]*(?:line[ \t]+)?\d+:)?/;
const scriptLocation = /[\w.-]*\/[^:\r\n"'\x60]+:[ \t]*(?:line[ \t]+)?\d+:/;
const missingVariable = new RegExp(
  String.raw`^[ \t]*(?:(?:${shellLocation.source}|${scriptLocation.source})[ \t]*)?` +
    String.raw`PAPERCLIP_(API_KEY|API_URL|RUN_ID|RUN_ENV_FILE|TASK_ID)(?:[ \t]*[:=][ \t]*|[ \t]+(?!unset))` +
    String.raw`(?:missing|unset|not set|parameter (?:null or )?not set(?: or null)?|unbound variable)[ \t]*(?=$|[.,;:!…])`,
  "gim",
);
const missingCredentials = /Paperclip[ \t]*인증[ \t]*정보가?[ \t]*(?:없(?:습니다|음|어서?|었다|었습니다|었음|었고)|누락(?:되었습니다|되었다|되었음|됨|돼서?))(?=$|[\s.,;:!…])/i;

export function paperclipAuthError(output: string, { missingKey, hasTask }: { missingKey?: boolean; hasTask?: boolean } = {}) {
  const serverError = paperclipServerAuthError(output);
  if (serverError) return serverError;

  for (const [, name] of output.matchAll(missingVariable)) {
    if (hasTask || name.toUpperCase() !== "TASK_ID") {
      missingKey = true;
      break;
    }
  }
  if (missingKey || missingCredentials.test(output)) {
    return { errorCode: "paperclip_auth_unavailable", errorMessage: "Paperclip credentials are unavailable to Hermes tools." };
  }
  return undefined;
}
