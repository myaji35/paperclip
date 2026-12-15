import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { reconcileHermesPaperclipSkills } from "./skills.js";

let root: string;
let home: string;
let target: string;
let a: string;
let b: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hermes-skills-")));
  vi.stubEnv("PAPERCLIP_HOME", path.join(root, "paperclip"));
  home = path.join(root, ".hermes");
  target = path.join(home, "skills", "complain");
  await fs.mkdir(path.dirname(target), { recursive: true });
  a = path.join(root, "skills", "company-a", "__versions__", "skill-a", "v1");
  b = path.join(root, "skills", "company-b", "__versions__", "skill-b", "v2");
  for (const source of [a, b]) {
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

function install(source: string, desired = true) {
  const key = "paperclipai/paperclip/complain";
  return reconcileHermesPaperclipSkills({
    env: { HERMES_HOME: home },
    paperclipRuntimeSkills: [{ key, runtimeName: "complain", source }],
  }, desired ? [key] : []);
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
  await install(original, false);
  await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a changed nested file triggers atomic replacement without unlinking the live skill", async () => {
  await install(a);
  await fs.writeFile(path.join(b, "scripts/run"), "two");
  const rename = vi.spyOn(fs, "rename");
  const unlink = vi.spyOn(fs, "unlink");
  await install(b);
  expect(rename).toHaveBeenCalledWith(expect.any(String), target);
  expect(await fs.readlink(target)).toBe(b);
  await Promise.all([install(a), install(b), install(a)]);
  expect([a, b]).toContain(await fs.readlink(target));
  expect(unlink).not.toHaveBeenCalledWith(target);
  expect(await fs.readdir(path.dirname(target))).toEqual(["complain"]);
});

test("a failed rename leaves the original skill available and removes only the temporary link", async () => {
  await install(a);
  await fs.writeFile(path.join(b, "SKILL.md"), "Changed");
  vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("rename failed"));
  await expect(install(b)).rejects.toThrow("rename failed");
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

test("replaces an evicted Paperclip version but never publishes a missing replacement", async () => {
  const missing = path.join(path.dirname(a), "evicted");
  await fs.symlink(missing, target);
  await install(b);
  expect(await fs.readlink(target)).toBe(b);
  await expect(install(missing)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readlink(target)).toBe(b);
});
