import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as snapshots from "@paperclipai/adapter-utils/workspace-restore-merge";
import { captureDirectorySnapshot, directorySnapshotSha256 } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { execute } from "./execute.js";
import { reconcileHermesPaperclipSkills } from "./skills.js";

let root: string;
let home: string;
let target: string;
let skills: string;
let a: string;
let a2: string;
let b: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hermes-skills-")));
  vi.stubEnv("PAPERCLIP_HOME", path.join(root, "paperclip"));
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  skills = path.join(root, "paperclip", "instances", "default", "skills");
  home = path.join(root, ".hermes");
  target = path.join(home, "skills", "complain");
  await fs.mkdir(path.dirname(target), { recursive: true });
  a = path.join(skills, "company-a", "__versions__", "skill-a", "v1");
  a2 = path.join(path.dirname(a), "v2");
  b = path.join(skills, "company-b", "__versions__", "skill-b", "v2");
  for (const source of [a, a2, b]) {
    await fs.mkdir(path.join(source, "scripts"), { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), "Same instructions");
    await fs.writeFile(path.join(source, "scripts/run"), "one");
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const key = "paperclipai/paperclip/complain";

function install(source: string, desired = true, onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>) {
  return reconcileHermesPaperclipSkills({
    env: { HERMES_HOME: home },
    paperclipRuntimeSkills: [{ key, runtimeName: "complain", source }],
  }, desired ? [key] : [], onLog);
}

test("alternating and concurrent companies reuse the original link for identical versions", async () => {
  await Promise.all([install(a), install(b)]);
  const original = await fs.readlink(target);
  expect([a, b]).toContain(original);
  const inode = (await fs.lstat(target)).ino;
  await install(a);
  await install(b);
  expect(await fs.readlink(target)).toBe(original);
  expect((await fs.lstat(target)).ino).toBe(inode);
  await install(original === a ? b : a, false);
  expect(await fs.readlink(target)).toBe(original);
});

test("the owning company deselecting a shared identical skill unlinks it for both companies", async () => {
  await install(a);
  await install(b);
  expect(await fs.readlink(target)).toBe(a);
  await install(a, false);
  await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a changed nested file within one company triggers atomic replacement without unlinking the live skill", async () => {
  await install(a);
  await fs.writeFile(path.join(a2, "scripts/run"), "two");
  const rename = vi.spyOn(fs, "rename");
  const unlink = vi.spyOn(fs, "unlink");
  await install(a2);
  expect(rename).toHaveBeenCalledWith(expect.any(String), target);
  expect(await fs.readlink(target)).toBe(a2);
  await Promise.all([install(a), install(a2), install(a)]);
  expect([a, a2]).toContain(await fs.readlink(target));
  expect(unlink).not.toHaveBeenCalledWith(target);
  expect(await fs.readdir(path.dirname(target))).toEqual(["complain"]);
});

test("a failed rename leaves the original skill available and removes only the temporary link", async () => {
  await install(a);
  await fs.writeFile(path.join(a2, "SKILL.md"), "Changed");
  vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("rename failed"));
  await expect(install(a2)).rejects.toThrow("rename failed");
  expect(await fs.readlink(target)).toBe(a);
  expect(await fs.readdir(path.dirname(target))).toEqual(["complain"]);
});

test("preserves user files and dangling links outside the managed versions directory", async () => {
  await fs.writeFile(target, "user data");
  await expect(install(a)).rejects.toThrow("occupied by another installation");
  expect(await fs.readFile(target, "utf8")).toBe("user data");
  await fs.rename(target, path.join(root, "user-file"));
  const other = path.join(root, "other", "__versions__", "missing");
  await fs.symlink(other, target);
  await expect(install(b)).rejects.toThrow("occupied by another installation");
  expect(await fs.readlink(target)).toBe(other);
});

test("replaces another company's evicted managed version but never publishes a missing replacement", async () => {
  const missing = path.join(path.dirname(a), "evicted");
  await fs.symlink(missing, target);
  await install(b);
  expect(await fs.readlink(target)).toBe(b);
  await expect(install(missing)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readlink(target)).toBe(b);
});

test("rejects different content from another company and keeps the original link", async () => {
  await install(a);
  await fs.writeFile(path.join(b, "scripts/run"), "two");
  await expect(install(b)).rejects.toThrow("occupied by another installation");
  expect(await fs.readlink(target)).toBe(a);
});

test.each(["outside", "short", "long"])("preserves version lookalike (%s)", async (kind) => {
  const other = kind === "outside"
    ? path.join(root, "elsewhere", "skills", "x", "__versions__", "y", "z")
    : kind === "short" ? path.dirname(a) : path.join(a, "extra");
  await fs.mkdir(other, { recursive: true });
  await fs.writeFile(path.join(other, "SKILL.md"), "User skill");
  await fs.symlink(other, target);
  await expect(install(a2)).rejects.toThrow("occupied by another installation");
  expect(await fs.readlink(target)).toBe(other);
});

test("accepts a canonical instance path when PAPERCLIP_HOME is a symlink", async () => {
  const alias = path.join(root, "alias");
  await fs.symlink(path.join(root, "paperclip"), alias);
  vi.stubEnv("PAPERCLIP_HOME", alias);
  await install(a);
  await fs.writeFile(path.join(a2, "scripts/run"), "two");
  await install(a2);
  expect(await fs.readlink(target)).toBe(a2);
});

test("preserves the rename error when temporary link cleanup also fails", async () => {
  await install(a);
  await fs.writeFile(path.join(a2, "scripts/run"), "two");
  vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("rename failed"));
  vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("cleanup failed"));
  await expect(install(a2)).rejects.toThrow("rename failed");
  expect(await fs.readlink(target)).toBe(a);
});

test("cleans stale .paperclip- symlinks and preserves regular files and unrelated links", async () => {
  const stale = path.join(home, "skills", `.paperclip-${randomUUID()}`);
  const file = path.join(home, "skills", ".paperclip-foo");
  const other = path.join(home, "skills", "other");
  await fs.symlink(a, stale);
  await fs.symlink(a, other);
  await fs.writeFile(file, "keep");
  await install(b);
  await expect(fs.lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(file, "utf8")).toBe("keep");
  expect(await fs.readlink(other)).toBe(a);
});

test("logs the actual linked source and any sha256 computed during comparison", async () => {
  const onLog = vi.fn(async () => {});
  const hash = directorySnapshotSha256(await captureDirectorySnapshot(a));
  await install(a, true, onLog);
  await install(b, true, onLog);
  await fs.writeFile(path.join(a2, "scripts/run"), "two");
  const next = directorySnapshotSha256(await captureDirectorySnapshot(a2));
  await install(a2, true, onLog);
  expect(onLog.mock.calls).toEqual([
    ["stdout", `[hermes] Skill ${key} -> ${a} (created)\n`],
    ["stdout", `[hermes] Skill ${key} -> ${a} (sha256 ${hash}, reused)\n`],
    ["stdout", `[hermes] Skill ${key} -> ${a2} (sha256 ${next}, replaced)\n`],
  ]);
});

async function writeChangedSkill(source: string) {
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "SKILL.md"), "Changed");
  return source;
}

test("atomically replaces a managed version with the same company's runtime skill", async () => {
  await install(a);
  const source = await writeChangedSkill(path.join(skills, "company-a", "__runtime__", "complain"));
  const rename = vi.spyOn(fs, "rename");
  const onLog = vi.fn(async () => {});
  await install(source, true, onLog);
  expect(rename).toHaveBeenCalledWith(expect.any(String), target);
  expect(await fs.readlink(target)).toBe(source);
  expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining(", replaced)"));
});

test.each(["company-b", "outside"])("rejects a changed non-version source (%s)", async (kind) => {
  await install(a);
  const source = await writeChangedSkill(kind === "outside"
    ? path.join(root, "local", "complain")
    : path.join(skills, kind, "__runtime__", "complain"));
  await expect(install(source)).rejects.toThrow("occupied by another installation");
  expect(await fs.readlink(target)).toBe(a);
});

test("removes stale UUID links but preserves .paperclip-user-notes", async () => {
  const stale = path.join(home, "skills", `.paperclip-${randomUUID()}`);
  const notes = path.join(home, "skills", ".paperclip-user-notes");
  await fs.symlink(a, stale);
  await fs.symlink(a, notes);
  await install(b);
  await expect(fs.lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readlink(notes)).toBe(a);
});

test("logs the resolved occupied link and requested source once", async () => {
  await fs.symlink(path.relative(path.dirname(target), a), target);
  await writeChangedSkill(b);
  const onLog = vi.fn(async () => {});
  await expect(install(b, true, onLog)).rejects.toThrow(
    `Cannot reconcile Hermes skill "${key}" because ${target} is occupied by another installation.`,
  );
  expect(onLog.mock.calls).toEqual([
    ["stderr", `[hermes] Skill ${key} occupied: ${target} -> ${a} (requested ${b})\n`],
  ]);
});

test("execute forwards skill logs before aborting on an occupied file", async () => {
  await fs.writeFile(target, "user data");
  const onLog = vi.fn(async () => {});
  const config = {
    env: { HERMES_HOME: home },
    paperclipRuntimeSkills: [{ key, runtimeName: "complain", source: a }],
    paperclipSkillSync: { desiredSkills: [key] },
  };
  await expect(execute({
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-a", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    context: {},
    config,
    onLog,
  })).rejects.toThrow("occupied by another installation");
  expect(onLog).toHaveBeenCalledWith("stderr",
    `[hermes] Skill ${key} occupied: ${target} -> (not a symlink) (requested ${a})\n`);
});

test("logs creation and same-path reuse without reading the skill tree", async () => {
  const capture = vi.spyOn(snapshots, "captureDirectorySnapshot");
  const onLog = vi.fn(async () => {});
  await install(a, true, onLog);
  await install(a, true, onLog);
  expect(capture).not.toHaveBeenCalledWith(a);
  expect(onLog.mock.calls).toEqual([
    ["stdout", `[hermes] Skill ${key} -> ${a} (created)\n`],
    ["stdout", `[hermes] Skill ${key} -> ${a} (reused)\n`],
  ]);
});

test("preserves links to hidden version staging directories", async () => {
  const staging = await writeChangedSkill(path.join(path.dirname(a), ".v1-staging"));
  await fs.symlink(staging, target);
  await expect(install(a)).rejects.toThrow("occupied by another installation");
  expect(await fs.readlink(target)).toBe(staging);
});
