import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AdapterSkillContext,
  AdapterSkillEntry,
  AdapterSkillSnapshot,
} from "@paperclipai/adapter-utils";
import {
  isPaperclipSkillSourceMissing,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
  resolvePaperclipInstanceRootForAdapter,
} from "@paperclipai/adapter-utils/server-utils";
import {
  captureDirectorySnapshot,
  directorySnapshotSha256,
  withDirectoryMergeLock,
} from "@paperclipai/adapter-utils/workspace-restore-merge";
import { fileURLToPath } from "node:url";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function resolveHermesHome(config: Record<string, unknown>): string {
  const env =
    typeof config.env === "object" && config.env !== null && !Array.isArray(config.env)
      ? (config.env as Record<string, unknown>)
      : {};
  const configuredHome = asString(env.HOME);
  const hermesHome = asString(env.HERMES_HOME);
  return hermesHome ? path.resolve(hermesHome) : path.join(configuredHome ? path.resolve(configuredHome) : os.homedir(), ".hermes");
}

interface SkillFrontmatter {
  name?: string;
  description?: string;
  version?: string;
  category?: string;
  metadata?: Record<string, unknown>;
}

function parseSkillFrontmatter(content: string): SkillFrontmatter {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return {};
  const frontmatter: Record<string, unknown> = {};
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val: unknown = line.slice(idx + 1).trim();
    // Strip quotes
    if (typeof val === "string" && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    frontmatter[key] = val;
  }
  return frontmatter as SkillFrontmatter;
}

async function scanHermesSkills(
  skillsHome: string,
): Promise<AdapterSkillEntry[]> {
  const entries: AdapterSkillEntry[] = [];

  try {
    const categories = await fs.readdir(skillsHome, { withFileTypes: true });
    for (const cat of categories) {
      if (!cat.isDirectory()) continue;
      const catPath = path.join(skillsHome, cat.name);

      // Check if the category directory itself has a SKILL.md (top-level skill)
      const topLevelSkillMd = path.join(catPath, "SKILL.md");
      if (await fs.stat(topLevelSkillMd).catch(() => null)) {
        entries.push(await buildSkillEntry(cat.name, topLevelSkillMd, cat.name));
      }

      // Scan for sub-skills
      const items = await fs.readdir(catPath, { withFileTypes: true }).catch(() => []);
      for (const item of items) {
        if (!item.isDirectory()) continue;
        const skillMd = path.join(catPath, item.name, "SKILL.md");
        if (await fs.stat(skillMd).catch(() => null)) {
          const key = item.name;
          entries.push(await buildSkillEntry(key, skillMd, `${cat.name}/${item.name}`));
        }
      }
    }
  } catch {
    // ~/.hermes/skills/ doesn't exist — no skills available
  }

  return entries.sort((a, b) => a.key.localeCompare(b.key));
}

async function buildSkillEntry(
  key: string,
  skillMdPath: string,
  categoryPath: string,
): Promise<AdapterSkillEntry> {
  let description: string | null = null;
  try {
    const content = await fs.readFile(skillMdPath, "utf8");
    const fm = parseSkillFrontmatter(content);
    description = fm.description ?? null;
  } catch {
    // ignore
  }

  return {
    key,
    runtimeName: key,
    desired: true, // Hermes loads all available skills
    managed: false,
    state: "installed",
    origin: "user_installed",
    originLabel: "Hermes skill",
    locationLabel: `~/.hermes/skills/${categoryPath}`,
    readOnly: true, // Hermes manages its own skills — Paperclip can't toggle them
    sourcePath: skillMdPath,
    targetPath: null,
    detail: description,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function buildHermesSkillSnapshot(config: Record<string, unknown>): Promise<AdapterSkillSnapshot> {
  const home = resolveHermesHome(config);
  const hermesSkillsHome = path.join(home, "skills");

  // 1. Scan Paperclip-managed skills (bundled with the adapter)
  const paperclipEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(config, paperclipEntries);
  const desiredSet = new Set(desiredSkills);
  const availableByKey = new Map(paperclipEntries.map((e) => [e.key, e]));

  // 2. Scan Hermes's own skills from ~/.hermes/skills/
  const hermesSkillEntries = await scanHermesSkills(hermesSkillsHome);
  const hermesKeys = new Set(hermesSkillEntries.map((e) => e.key));

  // 3. Merge: Paperclip skills first (ephemeral), then Hermes skills
  const entries: AdapterSkillEntry[] = [];
  const warnings: string[] = [];

  // Paperclip-managed skills
  for (const entry of paperclipEntries) {
    const desired = desiredSet.has(entry.key);
    entries.push({
      key: entry.key,
      runtimeName: entry.runtimeName,
      desired,
      managed: true,
      state: desired ? "configured" : "available",
      origin: "company_managed",
      originLabel: "Managed by Paperclip",
      readOnly: false,
      sourcePath: entry.source,
      targetPath: null,
      detail: desired
        ? "Will be available on the next run via Hermes skill loading."
        : null,
    });
  }

  // Hermes-installed skills (read-only, always loaded)
  for (const entry of hermesSkillEntries) {
    // Skip if Paperclip already manages a skill with the same key
    if (availableByKey.has(entry.key)) continue;
    entries.push(entry);
  }

  // Check for desired skills that don't exist
  for (const desiredSkill of desiredSkills) {
    if (availableByKey.has(desiredSkill) || hermesKeys.has(desiredSkill)) continue;
    warnings.push(
      `Desired skill "${desiredSkill}" is not available in Paperclip or Hermes skills.`,
    );
    entries.push({
      key: desiredSkill,
      runtimeName: null,
      desired: true,
      managed: true,
      state: "missing",
      origin: "external_unknown",
      originLabel: "External or unavailable",
      readOnly: false,
      sourcePath: null,
      targetPath: null,
      detail:
        "Cannot find this skill in Paperclip or ~/.hermes/skills/.",
    });
  }

  return {
    adapterType: "hermes_local",
    supported: true,
    mode: "persistent",
    desiredSkills,
    entries,
    warnings,
  };
}

export async function listHermesSkills(
  ctx: AdapterSkillContext,
): Promise<AdapterSkillSnapshot> {
  return buildHermesSkillSnapshot(ctx.config);
}

const temporarySkillLink = /^\.paperclip-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type SkillLog = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

function skillsRootCompany(source: string, skillsRoots: string[]): string | null {
  for (const root of skillsRoots) {
    const relative = path.relative(root, path.resolve(source));
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const parts = relative.split(path.sep);
    if (parts.length >= 2 && parts[0] && !parts[0].startsWith(".")) return parts[0];
  }
  return null;
}

function managedVersionCompany(source: string, skillsRoots: string[]): string | null {
  for (const root of skillsRoots) {
    const relative = path.relative(root, path.resolve(source));
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const parts = relative.split(path.sep);
    if (parts.length !== 4 || parts[1] !== "__versions__") continue;
    if (parts.some((part) => !part || part.startsWith("."))) continue;
    return parts[0];
  }
  return null;
}

async function versionHash(source: string) {
  return directorySnapshotSha256(await captureDirectorySnapshot(source));
}

async function installHermesSkill(key: string, source: string, target: string, skillsRoots: string[], onLog?: SkillLog) {
  // Create exclusively. The shared symlink repair helper would unlink a
  // dangling user link before we could establish ownership.
  try {
    await fs.symlink(source, target);
    return { source, action: "created", hash: null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  const occupied = async (link: string | null) => {
    const current = link ? path.resolve(path.dirname(target), link) : "(not a symlink)";
    try {
      await onLog?.("stderr", `[hermes] Skill ${key} occupied: ${target} -> ${current} (requested ${source})\n`);
    } catch {
      // Preserve the installation error if logging fails.
    }
    return new Error(
      `Cannot reconcile Hermes skill "${key}" because ${target} is occupied by another installation.`,
    );
  };
  const link = await fs.readlink(target).catch(() => null);
  if (!link) throw await occupied(link);
  const current = path.resolve(path.dirname(target), link);
  if (current === source) return { source, action: "reused", hash: null };
  const owner = managedVersionCompany(current, skillsRoots);
  if (!owner) throw await occupied(link);

  // Old immutable snapshots may have been evicted. Only the old side may
  // be missing; never publish a replacement whose source cannot be read.
  const [previous, next] = await Promise.all([
    versionHash(current).catch((error) => {
      if (error.code === "ENOENT" && error.path === current) return null;
      throw error;
    }),
    versionHash(source),
  ]);
  if (previous === next) return { source: current, action: "reused", hash: previous };

  // An evicted managed version has no live content to displace, even across companies.
  if (previous !== null && owner !== skillsRootCompany(source, skillsRoots)) throw await occupied(link);

  const temporary = path.join(path.dirname(target), `.paperclip-${randomUUID()}`);
  await fs.symlink(source, temporary);
  try {
    const latest = await fs.readlink(target).catch(() => null);
    if (latest !== link) throw await occupied(latest);
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
  return { source, action: "replaced", hash: next };
}

export async function reconcileHermesPaperclipSkills(
  config: Record<string, unknown>,
  requestedDesiredSkills?: string[],
  onLog?: SkillLog,
): Promise<string[]> {
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredSkills = requestedDesiredSkills
    ? Array.from(new Set([
        ...resolveLegacyPaperclipDesiredSkillNames({}, availableEntries),
        ...requestedDesiredSkills,
      ]))
    : resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);
  const desiredSet = new Set(desiredSkills);
  const skillsHome = path.join(resolveHermesHome(config), "skills");
  await fs.mkdir(skillsHome, { recursive: true });
  const availableByRuntimeName = new Map(availableEntries.map((entry) => [entry.runtimeName, entry]));

  const instance = resolvePaperclipInstanceRootForAdapter();
  const canonical = await fs.realpath(instance).catch(() => instance);
  const skillsRoots = [path.join(instance, "skills"), path.join(canonical, "skills")];

  // Serialize installation and deselection across agents sharing this home.
  await withDirectoryMergeLock(skillsHome, async (directory) => {
    const installed = await readInstalledSkillTargets(directory);
    for (const [name, entry] of installed) {
      if (entry.kind === "symlink" && temporarySkillLink.test(name)) {
        await fs.unlink(path.join(directory, name));
        installed.delete(name);
      }
    }
    for (const entry of availableEntries) {
      if (!desiredSet.has(entry.key) || isPaperclipSkillSourceMissing(entry)) continue;
      const name = entry.runtimeName;
      if (path.basename(name) !== name || name === "." || name === "..") {
        throw new Error(`Invalid Hermes skill name "${name}".`);
      }
      const result = await installHermesSkill(entry.key, path.resolve(entry.source), path.join(directory, name), skillsRoots, onLog);
      if (onLog) {
        const hash = result.hash ? `sha256 ${result.hash}, ` : "";
        await onLog("stdout", `[hermes] Skill ${entry.key} -> ${result.source} (${hash}${result.action})\n`);
      }
    }

    for (const [name, installedEntry] of installed) {
      const available = availableByRuntimeName.get(name);
      if (!available || desiredSet.has(available.key)) continue;
      if (installedEntry.kind !== "symlink" || installedEntry.targetPath !== available.source) continue;
      const target = path.join(directory, name);
      const link = await fs.readlink(target).catch(() => null);
      if (link && path.resolve(directory, link) === available.source) await fs.unlink(target);
    }
  }, process.env, "hermes_skill_reconcile");

  return desiredSkills;
}

export async function syncHermesSkills(
  ctx: AdapterSkillContext,
  desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  await reconcileHermesPaperclipSkills(ctx.config, desiredSkills);
  return buildHermesSkillSnapshot(ctx.config);
}

export function resolveHermesDesiredSkillNames(
  config: Record<string, unknown>,
  availableEntries: Array<{ key: string; runtimeName?: string | null }>,
): string[] {
  return resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);
}
