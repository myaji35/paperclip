import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { cleanupRunEnvFiles, paperclipAuthError, withRunEnv } from "./paperclip-auth.js";

it.skipIf(!process.getuid)("removes only expired private run files during a sweep", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hermes-cleanup-test-"));
  vi.stubEnv("TMPDIR", root);
  try {
    const old = new Date(Date.now() - 49 * 60 * 60 * 1000);
    const stale = await fs.mkdtemp(path.join(root, "paperclip-hermes-run-"));
    const fresh = await fs.mkdtemp(path.join(root, "paperclip-hermes-run-"));
    const other = await fs.mkdtemp(path.join(root, "unrelated-"));
    for (const dir of [stale, fresh, other]) {
      const file = path.join(dir, "run.env");
      await fs.writeFile(file, "", { mode: 0o600 });
      if (dir !== fresh) {
        await fs.utimes(file, old, old);
        await fs.utimes(dir, old, old);
      }
    }
    await fs.symlink(other, path.join(root, "paperclip-hermes-run-ABC123"));
    await cleanupRunEnvFiles(() => undefined, async () => new Set());
    expect(await fs.readdir(root)).not.toContain(path.basename(stale));
    await fs.access(path.join(fresh, "run.env"));
    await fs.access(path.join(other, "run.env"));
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(!process.getuid).each([0o022, 0o000, 0o277])("creates a private file under umask %i", async mask => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hermes-mode-"));
  vi.stubEnv("TMPDIR", root);
  const open = vi.spyOn(fs, "open");
  const previous = process.umask(mask);
  try {
    const env: Record<string, string> = { PAPERCLIP_API_KEY: "fixture" };
    await withRunEnv(env, async () => {
      expect(open).toHaveBeenCalledWith(env.PAPERCLIP_RUN_ENV_FILE, "wx", 0o600);
      expect((await fs.stat(env.PAPERCLIP_RUN_ENV_FILE)).mode & 0o777).toBe(0o600);
    });
  } finally {
    process.umask(previous);
    open.mockRestore();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  "Paperclip 인증 정보가 없으면 저장이 실패하니 먼저 확인했습니다. 댓글 등록 완료.",
  "Paperclip 인증 정보가 없는지 확인했습니다.",
  "Paperclip 인증 정보가 없을 때 사용할 안내문입니다.",
  "Paperclip 인증 정보가 없다면 확인하세요.",
  "Paperclip 인증 정보가 누락되었는지 확인했습니다.",
  "PAPERCLIP_API_KEY not set? No, it is set.",
  "PAPERCLIP_API_KEY missing?",
  "PAPERCLIP_API_URL missing from docs table",
  "The guide mentions PAPERCLIP_API_KEY missing.",
  "unset PAPERCLIP_API_KEY",
  "PAPERCLIP_API_KEY unset",
  "PAPERCLIP_API_KEY is unset",
  "PAPERCLIP_API_KEY is unset, so I sourced run.env and it worked.",
  "The guide mentions ./x.sh:2: PAPERCLIP_API_KEY: parameter not set",
  "The guide mentions /path/s.sh: line 2: PAPERCLIP_API_KEY: unbound variable",
  '"zsh:1: PAPERCLIP_API_KEY: parameter not set"',
  "'/path/s.sh: line 2: PAPERCLIP_API_KEY: unbound variable'",
  "dash: 1: PAPERCLIP_API_KEY: parameter not set?",
])("ignores conditional or quoted local diagnostics: %s", (output) => {
  expect(paperclipAuthError(output, { hasTask: true })).toBeUndefined();
});

it.each([
  "Paperclip 인증 정보가 없습니다",
  "Paperclip 인증 정보가 없음.",
  "Paperclip 인증 정보가 없어서 저장하지 못했습니다.",
  "Paperclip 인증 정보가 없었습니다.",
  "Paperclip 인증 정보가 누락되었습니다.",
  "Paperclip 인증 정보가 누락됨",
  "Paperclip 인증 정보가 누락돼 저장이 실패했습니다.",
  "  PAPERCLIP_API_KEY missing.",
  "PAPERCLIP_API_KEY=unset",
  "PAPERCLIP_API_KEY: unset",
  "bash: PAPERCLIP_API_KEY: unbound variable",
  "sh: line 12: PAPERCLIP_API_KEY: parameter null or not set",
  "zsh:1: PAPERCLIP_API_KEY: parameter not set",
  "dash: 1: PAPERCLIP_API_KEY: parameter not set",
  "sh: 1: PAPERCLIP_API_KEY: parameter not set",
  "bash: 2: PAPERCLIP_API_KEY: unbound variable",
  "/path/s.sh: line 2: PAPERCLIP_API_KEY: unbound variable",
  "/bin/bash: PAPERCLIP_API_KEY: unbound variable",
  "/bin/bash: PAPERCLIP_API_KEY: parameter null or not set",
  "/bin/sh: PAPERCLIP_API_KEY: unbound variable",
  "/bin/sh: 1: PAPERCLIP_API_KEY: parameter not set",
  "/bin/dash: 1: PAPERCLIP_API_KEY: parameter not set or null",
  "dash: 1: PAPERCLIP_API_KEY: parameter not set or null",
  "./x.sh: 2: PAPERCLIP_API_KEY: parameter not set",
  "./x.sh:2: PAPERCLIP_API_KEY: parameter not set",
  "/bin/bash: line 1: PAPERCLIP_API_KEY: unbound variable",
  "./scripts/run.sh: line 3: PAPERCLIP_API_KEY: unbound variable",
  "Checking environment\n  PAPERCLIP_RUN_ENV_FILE missing",
])("recognizes a local credential diagnostic: %s", (output) => {
  expect(paperclipAuthError(output, { hasTask: true })?.errorCode).toBe("paperclip_auth_unavailable");
});
