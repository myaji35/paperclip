import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

import { execute } from "./execute.js";
import { sessionCodec } from "./index.js";

const SESSION_ID = "20261006_200000_abcdef";
const INSTRUCTIONS = "Synthetic governance marker: request approval before governed actions.";

interface Invocation {
  file?: string;
  mode?: number;
  spawnOk: boolean;
  shellOk: boolean;
  args: string[];
  systemPrompt: string | null;
  runId: string;
}

describe("Hermes managed instruction delivery (real capture process)", () => {
  let dir: string;
  let command: string;
  let instructionsFilePath: string;
  let capturePath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-instructions-"));
    command = path.join(dir, "hermes.cjs");
    instructionsFilePath = path.join(dir, "instructions.md");
    capturePath = path.join(dir, "invocations.jsonl");
    await fs.writeFile(instructionsFilePath, INSTRUCTIONS);
    await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = process.env.PAPERCLIP_RUN_ENV_FILE;
const names = ["PAPERCLIP_API_URL", "PAPERCLIP_API_KEY", "PAPERCLIP_RUN_ID", "PAPERCLIP_TASK_ID"];
const line = args[args.indexOf("-q") + 1].split("\\n").find(line => line.startsWith("set +x;"));
const shell = file && line && require("node:child_process").spawnSync("/bin/bash", [
  "-c", line + '\\nwhile read -r name && read -r value; do [[ "\${!name}" == "$value" ]] || exit 2; done'
], {
  env: process.env.OMIT_PATH ? {} : { PAPERCLIP_RUN_ENV_FILE: args.includes("--resume") ? "/stale" : file },
  input: names.flatMap(name => [name, process.env[name]]).join("\\n") + "\\n",
  stdio: ["pipe", "ignore", "ignore"],
});
fs.appendFileSync(process.env.CAPTURE_PATH, JSON.stringify({
  args, file, mode: file && (fs.statSync(file).mode & 0o777),
  spawnOk: names.every(name => Boolean(process.env[name])) &&
    process.env.PAPERCLIP_RUN_ID === "run-fresh" && process.env.PAPERCLIP_TASK_ID === "task-synthetic" &&
    require("node:crypto").createHash("sha256").update(process.env.PAPERCLIP_API_KEY).digest("hex") === process.env.EXPECTED_DIGEST,
  shellOk: shell?.status === 0,
  systemPrompt: process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT ?? null,
  runId: process.env.PAPERCLIP_RUN_ID,
}) + "\\n");
if (process.env.FIXTURE_STDOUT) console.log(process.env.FIXTURE_STDOUT);
if (args.includes("missing-session")) {
  console.error("\\u001b[1;31mSession missing-session not found.\\u001b[0m");
  process.exit(1);
}
if (process.env.FIXTURE_PROVIDER_ERROR) {
  console.error(process.env.FIXTURE_PROVIDER_ERROR);
  process.exit(1);
}
console.log("Fixture completed\\nsession_id: ${SESSION_ID}");
`, { mode: 0o700 });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function context(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
    return {
      runId: "run-fresh",
      agent: {
        id: "agent-synthetic", companyId: "company-synthetic", name: "Hermes fixture",
        adapterType: "hermes_local", adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task-synthetic" },
      config: {
        hermesCommand: command, provider: "openrouter", model: "fixture-model", cwd: dir,
        instructionsFilePath, env: { CAPTURE_PATH: capturePath }, timeoutSec: 10, graceSec: 1,
      },
      context: {
        issueId: "task-synthetic",
        paperclipTaskMarkdownAssignment: "Complete current synthetic task.",
        paperclipTaskMarkdownCompact: "Current synthetic task.",
        paperclipWake: {
          reason: "issue_commented",
          issue: { id: "task-synthetic", title: "Synthetic task", status: "in_progress" },
          comments: [{ id: "comment-synthetic", body: "Fresh human direction." }],
          commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
          fallbackFetchNeeded: false,
        },
      },
      onLog: async () => {},
      ...overrides,
    };
  }

  async function invocations(): Promise<Invocation[]> {
    return (await fs.readFile(capturePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  }

  function query(invocation: Invocation): string {
    return invocation.args[invocation.args.indexOf("-q") + 1];
  }

  it.each([false, true])("keeps instructions out of fresh and resumed user turns (conversation=%s)", async (conversationMode) => {
    const fresh = context();
    fresh.context.conversationMode = conversationMode;
    const first = await execute(fresh);
    const params = sessionCodec.deserialize(sessionCodec.serialize(first.sessionParams ?? null));
    expect(params?.sessionId).toBe(SESSION_ID);
    await execute({ ...fresh, runId: "run-resumed", runtime: { ...fresh.runtime, sessionParams: params } });

    const [initial, resumed] = await invocations();
    expect(initial.args).not.toContain("--resume");
    expect(resumed.args.slice(resumed.args.indexOf("--resume"))).toEqual(["--resume", SESSION_ID]);
    for (const invocation of [initial, resumed]) {
      expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
      expect(invocation.systemPrompt).toContain(`Resolve any relative file references from ${dir}/`);
      expect(query(invocation)).not.toContain(INSTRUCTIONS);
      expect(query(invocation)).not.toContain("Safe multiline update pattern:");
      expect(query(invocation)).toContain("Fresh human direction.");
      expect(query(invocation)).toContain(invocation.runId);
      expect(query(invocation)).toContain("company-synthetic");
      expect(invocation.systemPrompt).toContain("$PAPERCLIP_API_KEY");
      expect(invocation.systemPrompt).toContain('-H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID"');
      expect(invocation.systemPrompt).toContain("body=$(cat <<'MD'");
      expect(invocation.systemPrompt).toContain("--data-binary @-");
      expect(invocation.systemPrompt).toContain('$api/issues/$PAPERCLIP_TASK_ID');
      expect(invocation.systemPrompt).not.toContain(invocation.runId);
    }
  });

  it("reapplies current instructions after edits and a session reset", async () => {
    const ctx = context();
    await execute(ctx);
    await fs.writeFile(instructionsFilePath, "Updated governance marker.");
    await execute({ ...ctx, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    await execute({ ...ctx, runId: "run-reset" });
    const [, edited, reset] = await invocations();
    for (const invocation of [edited, reset]) {
      expect(invocation.systemPrompt).toContain("Updated governance marker.");
      expect(invocation.systemPrompt).not.toContain(INSTRUCTIONS);
      expect(query(invocation)).not.toContain("Updated governance marker.");
    }
    expect(reset.args).not.toContain("--resume");
  });

  it("uses fresh wake context when persistence is disabled despite stored session params", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, config: { ...ctx.config, persistSession: false }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    const [invocation] = await invocations();
    expect(invocation.args).not.toContain("--resume");
    expect(query(invocation)).toContain("## Paperclip Wake Payload");
    expect(query(invocation)).not.toContain("## Paperclip Resume Delta");
    expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
    expect(result.sessionParams).toBeUndefined();
  });

  it("keeps custom templates and quiet mode dynamic while preserving a configured system overlay", async () => {
    const ctx = context();
    await execute({ ...ctx, config: {
      ...ctx.config, quiet: true, promptTemplate: "Current custom direction for {{runId}}.",
      env: { CAPTURE_PATH: capturePath, HERMES_EPHEMERAL_SYSTEM_PROMPT: "User configured system guidance." },
    }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    const [invocation] = await invocations();
    expect(invocation.args).toContain("-Q");
    expect(query(invocation)).toContain("Current custom direction for run-fresh.");
    expect(query(invocation)).not.toContain(INSTRUCTIONS);
    expect(invocation.systemPrompt).toContain("User configured system guidance.");
    expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
  });

  it.each([false, true])("keeps an empty wake runnable with current identity (conversation=%s)", async (conversationMode) => {
    await execute(context({ context: { conversationMode } }));
    const [invocation] = await invocations();
    expect(query(invocation)).toContain("run-fresh");
    expect(query(invocation)).not.toContain(INSTRUCTIONS);
    expect(invocation.systemPrompt).toContain(INSTRUCTIONS);
  });

  it("surfaces a missing session without automatically restarting work", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, runtime: { ...ctx.runtime, sessionParams: { sessionId: "missing-session" } } });
    const calls = await invocations();
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("--resume");
    expect(calls[0].systemPrompt).toContain(INSTRUCTIONS);
    expect(result.exitCode).toBe(1);
    expect(result.sessionParams).toBeUndefined();
  });

  it("does not retry provider failures as a missing session", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, config: { ...ctx.config, env: { CAPTURE_PATH: capturePath, FIXTURE_PROVIDER_ERROR: "Error: provider unavailable" } }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    expect(await invocations()).toHaveLength(1);
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBe("Error: provider unavailable");
  });

  it("preserves failed work even when its output contains a missing-session diagnostic", async () => {
    const ctx = context();
    const result = await execute({ ...ctx, config: { ...ctx.config, env: {
      CAPTURE_PATH: capturePath,
      FIXTURE_STDOUT: `Already updated the task.\nSession ${SESSION_ID} not found.`,
      FIXTURE_PROVIDER_ERROR: "Error: provider unavailable after tool execution",
    } }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    expect(await invocations()).toHaveLength(1);
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("Already updated the task.");
    expect(result.errorMessage).toBe("Error: provider unavailable after tool execution");
  });

  it("removes an obsolete instruction overlay when the bundle is removed", async () => {
    const ctx = context();
    await execute(ctx);
    await execute({ ...ctx, config: { ...ctx.config, instructionsFilePath: undefined }, runtime: { ...ctx.runtime, sessionParams: { sessionId: SESSION_ID } } });
    const [, resumed] = await invocations();
    expect(resumed.systemPrompt).not.toContain(INSTRUCTIONS);
    expect(resumed.systemPrompt).toContain("Paperclip API guidance:");
    expect(query(resumed)).toContain("Fresh human direction.");
  });

  it.each([false, true])("delivers the current run to an isolated shell (recovery=%s)", async (recovery) => {
    const token = "pc-run-jwt-CANARY";
    const logs: string[] = [];
    const ctx = context({ authToken: token, onLog: async (_, chunk) => { logs.push(chunk); } });
    if (recovery) {
      ctx.context.paperclipWake = { reason: "source_scoped_recovery_action", issue: { id: "task-synthetic", title: "Recovery" }, recovery: { kind: "missing_disposition" } };
      ctx.runtime.sessionParams = { sessionId: SESSION_ID };
    }
    ctx.config.env = { CAPTURE_PATH: capturePath, EXPECTED_DIGEST: createHash("sha256").update(token).digest("hex") };
    ctx.config.promptTemplate = "custom assignment";
    const result = await execute(ctx);
    const [call] = await invocations();
    expect(JSON.stringify([call, logs, result]).includes(token)).toBe(false);
    expect(call.spawnOk).toBe(true);
    expect(call.mode).toBe(0o600);
    expect(call.shellOk).toBe(true);
    expect(query(call)).toContain('source "$PAPERCLIP_RUN_ENV_FILE"');
    expect(query(call)).toContain("task-synthetic");
    expect(query(call)).toContain("X-Paperclip-Run-Id");
    expect(query(call).includes("custom assignment")).toBe(!recovery);
    if (recovery) expect(query(call).includes(call.file!)).toBe(true);
    await expect(fs.stat(call.file!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("assigns the current run.env path on a fresh session without client env passthrough", async () => {
    const token = "pc-run-jwt-CANARY";
    const ctx = context({ authToken: token });
    ctx.config.env = { CAPTURE_PATH: capturePath, OMIT_PATH: "1" };
    await execute(ctx);
    const [call] = await invocations();
    expect(JSON.stringify(call).includes(token)).toBe(false);
    expect(call.args).not.toContain("--resume");
    expect(query(call).includes(`PAPERCLIP_RUN_ENV_FILE='${call.file}';`)).toBe(true);
    expect(call.shellOk).toBe(true);
  });

  it("redacts echoed credentials and cleans up on failure", async () => {
    const token = "pc-run-jwt-CANARY";
    const logs: string[] = [];
    const ctx = context({ authToken: token, onLog: async (_, chunk) => { logs.push(chunk); } });
    const runtimeToken = "runtime-tools-CANARY";
    ctx.runtimeTools = {
      version: 1, guidance: "", mcpEndpoint: "", expiresAt: "", bearerToken: runtimeToken,
      rest: { connectionsSearch: "", connectionRequest: "" }, tools: ["connections_search", "connection_request"],
    };
    ctx.config.env = { CAPTURE_PATH: capturePath, FIXTURE_PROVIDER_ERROR: "Error: " + token, FIXTURE_STDOUT: runtimeToken };
    const result = await execute(ctx);
    const [call] = await invocations();
    const visible = JSON.stringify([call, logs, result.resultJson, result.errorMessage, result.summary]);
    expect([token, runtimeToken].some(secret => visible.includes(secret))).toBe(false);
    await expect(fs.stat(call.file!)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
