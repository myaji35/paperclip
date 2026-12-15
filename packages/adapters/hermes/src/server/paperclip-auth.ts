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

// A shared temp root can contain files from several control planes. Only a
// verified local token can authorize early removal. Never source the file.
export async function cleanupRunEnvFiles(
  identify: (token: string) => string | undefined,
  findActive: (ids: string[]) => Promise<Set<string>>,
) {
  if (!process.getuid) return 0;
  let failureCount = 0;
  const root = os.tmpdir();
  const uid = process.getuid();
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  const candidates: { file: string; id?: string; ino: number }[] = [];
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(runDirPrefix) ||
        entry.name.length !== runDirPrefix.length + 6) continue;
    const dir = path.join(root, entry.name);
    try {
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) continue;
      const file = path.join(dir, "run.env");
      const info = await fs.lstat(file);
      if (!info.isFile() || info.uid !== uid) continue;
      const expired = stat.mtimeMs < cutoff && info.mtimeMs < cutoff;
      let id: string | undefined;
      if (info.size <= 64 * 1024) {
        const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const contents = await handle.readFile("utf8");
          const token = /^export PAPERCLIP_API_KEY='([\w.-]+)'$/m.exec(contents)?.[1];
          const runId = /^export PAPERCLIP_RUN_ID='([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})'$/m.exec(contents)?.[1];
          // An expired JWT cannot prove ownership, but an active row still
          // protects an old file from the age-based sweep.
          if (runId && (expired || (token && identify(token) === runId))) id = runId;
        } finally {
          await handle.close();
        }
      }
      if (id || expired) candidates.push({ file, id, ino: info.ino });
    } catch (error) {
      // Another sweep or the run's own cleanup can remove a file first.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") failureCount++;
    }
  }
  const ids = [...new Set(candidates.flatMap(({ id }) => id ? [id] : []))];
  const active = ids.length ? await findActive(ids) : new Set<string>();
  for (const { file, id, ino } of candidates) {
    if (id && active.has(id)) continue;
    try {
      if ((await fs.lstat(file)).ino !== ino) continue;
      await fs.unlink(file);
      await fs.rmdir(path.dirname(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") failureCount++;
    }
  }
  return failureCount;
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
  const dir = await fs.mkdtemp(path.join(root, runDirPrefix));
  try {
    await fs.chmod(dir, 0o700);
    const file = path.join(dir, "run.env");
    const lines = runVariables.map(name => env[name] ? "export " + name + "=" + quote(env[name]) : "unset " + name);
    const handle = await fs.open(file, "wx", 0o600);
    try {
      // A restrictive umask can remove owner bits. Restore them before writing.
      await handle.chmod(0o600);
      await handle.writeFile(lines.join("\n") + "\n");
    } finally {
      await handle.close();
    }
    env.PAPERCLIP_RUN_ENV_FILE = file;
    const assignment = "PAPERCLIP_RUN_ENV_FILE=" + quote(file) + "; ";
    return await spawn([
      "Use a fresh terminal subshell ( ... ) for each Paperclip request. Inside it, first run:",
      'set +x; ' + assignment + 'source "$PAPERCLIP_RUN_ENV_FILE" || exit 1',
      "Never print the file or key. In that subshell use Authorization: Bearer $PAPERCLIP_API_KEY for every request and X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID for writes.",
    ].join("\n"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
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
