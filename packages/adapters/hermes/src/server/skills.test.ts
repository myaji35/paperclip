import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { execute } from "./execute.js";
import { syncHermesSkills } from "./skills.js";

test("alternating companies and revisions leave running Hermes skills and the original home intact", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hermes-skills-"));
  try {
    const base = path.join(root, ".hermes");
    const global = path.join(base, "skills");
    await fs.mkdir(path.join(global, "native"), { recursive: true });
    await fs.writeFile(path.join(global, "native", "SKILL.md"), "native");
    await fs.writeFile(path.join(base, "config.yaml"), "model: test");
    const command = path.join(root, "fake-hermes");
    await fs.writeFile(command, '#!/bin/sh\nprintf %s "$HERMES_HOME" > "$RESULT"\necho done\n', { mode: 0o755 });

    async function prepare(companyId: string, version: string) {
      const source = path.join(root, "skills", companyId, "__versions__", version);
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, "SKILL.md"), companyId + version);
      return { key: "paperclipai/paperclip/complain", runtimeName: "complain", source };
    }
    const first = await prepare("a", "1");
    await fs.symlink(first.source, path.join(global, "complain"));
    await fs.symlink(first.source, path.join(global, "unassigned"));
    await fs.writeFile(path.join(global, "paperclip"), "user file");

    async function run(companyId: string, version: string) {
      const result = path.join(root, companyId + version);
      const skill = await prepare(companyId, version);
      const config = {
        command,
        provider: "auto",
        env: { HERMES_HOME: base, RESULT: result },
        paperclipRuntimeSkills: [skill],
        paperclipSkillSync: { desiredSkills: [skill.key] },
      };
      const ctx = { agentId: "agent", companyId, adapterType: "hermes_local", config };
      await Promise.all([syncHermesSkills(ctx, [skill.key]), syncHermesSkills(ctx, [skill.key])]);
      await execute({
        runId: companyId + version,
        agent: { id: "agent", name: "test", companyId, adapterType: "hermes_local", adapterConfig: config },
        config,
        context: {},
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        onLog: async () => {},
      });
      const home = await fs.readFile(result, "utf8");
      expect(await fs.readlink(path.join(home, "skills", "complain"))).toBe(skill.source);
      expect(await fs.readFile(path.join(home, "config.yaml"), "utf8")).toBe("model: test");
      expect(await fs.readFile(path.join(home, "skills/native/SKILL.md"), "utf8")).toBe("native");
      await expect(fs.lstat(path.join(home, "skills/unassigned"))).rejects.toMatchObject({ code: "ENOENT" });
      return home;
    }

    const a = await run("a", "1");
    const b = await run("b", "1");
    expect(await run("a", "1")).toBe(a);
    expect(await run("a", "2")).not.toBe(a);
    expect(await fs.readFile(path.join(a, "skills/complain/SKILL.md"), "utf8")).toBe("a1");
    expect(await fs.readFile(path.join(b, "skills/complain/SKILL.md"), "utf8")).toBe("b1");
    expect(await fs.readlink(path.join(global, "complain"))).toBe(first.source);
    expect(await fs.readFile(path.join(global, "paperclip"), "utf8")).toBe("user file");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
