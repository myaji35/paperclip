import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withRunEnv } from "./paperclip-auth.js";

it.skipIf(!process.getuid)("removes only expired private run files on first use", async () => {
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
    await withRunEnv({ PAPERCLIP_API_KEY: "fixture" }, false, async () => {});
    expect(await fs.readdir(root)).not.toContain(path.basename(stale));
    await fs.access(path.join(fresh, "run.env"));
    await fs.access(path.join(other, "run.env"));
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});
