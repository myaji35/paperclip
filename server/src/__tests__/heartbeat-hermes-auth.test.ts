import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import * as runJwtUsage from "../services/run-jwt-usage.js";
import express from "express";
import request from "supertest";
import { actorMiddleware } from "../middleware/auth.js";
import { classifyContinuationFailure, recoveryService } from "../services/recovery/service.js";
import { logger } from "../middleware/logger.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, vi, describe, expect, it } from "vitest";
import { activityLog, issueComments, issueRecoveryActions, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.js";
import * as heartbeatRecovery from "../services/heartbeat/recovery.js";
import { heartbeatService } from "../services/heartbeat.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping Hermes authentication tests: ${support.reason}`);

describePostgres("Hermes run authentication", () => {
  const adapterTypes = ["hermes_local", "hermes_gateway"];
  const captured = new Map<string, AdapterExecutionContext>();
  let report: ((ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>) | undefined;
  let behavior = "authenticate";
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let tempRoot: string | undefined;

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "heartbeat-hermes-auth-tmp-"));
    vi.stubEnv("TMPDIR", tempRoot);
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "test-secret");
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-hermes-auth-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "context-user", name: "Context user", email: "context-user@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
    for (const adapterType of adapterTypes) registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: adapterType === "hermes_local",
      execute: async (ctx) => {
        captured.set(ctx.runId, ctx);
        if (behavior === "authenticate" && ctx.authToken) {
          const app = express();
          app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
          app.get("/api/agents/me", (req, res) => res.sendStatus(req.actor.source === "agent_jwt" ? 200 : 401));
          await request(app).get("/api/agents/me").set("Authorization", "Bearer " + ctx.authToken).expect(200);
        }
        if (report) return report(ctx);
        if (behavior === "reject") {
          return { exitCode: 0, signal: null, timedOut: false, errorCode: "paperclip_auth_failed",
            errorMessage: "Paperclip rejected run credentials" };
        }
        if (behavior === "disposed") {
          await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(ctx.context.issueId)));
        }
        return { exitCode: 0, signal: null, timedOut: false, sessionId: "context-session", resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 30_000);
  afterAll(async () => {
    try {
      await heartbeat?.drainActiveRunExecutions();
      for (const type of adapterTypes) unregisterServerAdapter(type);
      await db?.$client.end({ timeout: 0 });
      await temporary?.cleanup();
    } finally {
      vi.unstubAllEnvs();
      if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });
  async function seed(adapterType: string, withIssue = true) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Task context fixture", defaultResponsibleUserId: "context-user", issuePrefix: `T${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "context-user",
      membershipRole: "member", status: "active" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Context reader", adapterType, status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    if (withIssue) await db.insert(issues).values({
      id: issueId, companyId, title: "Task context fixture", description: "Assignment description canary",
      status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "context-user", issueNumber: 1,
    });
    return { companyId, agentId, issueId };
  }

  for (const adapterType of adapterTypes) {
    it(`${adapterType}: normal and recovery delivery`, async () => {
      for (const wake of ["normal", "recovery"]) {
        // Completion can enqueue continuation work; isolate admission per wake.
        const f = await seed(adapterType);
        // System continuation admission requires a durable source run.
        const parentRunId = randomUUID();
        if (wake === "recovery") await db.insert(heartbeatRuns).values({
          id: parentRunId, companyId: f.companyId, agentId: f.agentId,
          invocationSource: "on_demand", status: "succeeded", contextSnapshot: { issueId: f.issueId },
        });
        const run = await heartbeat.wakeup(f.agentId, wake === "normal" ? {
          source: "on_demand", triggerDetail: "manual", reason: "issue_assigned",
          payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, skipIssueComment: true },
        } : {
          source: "automation", triggerDetail: "system", reason: "issue_continuation_needed", payload: { issueId: f.issueId },
          contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_continuation_needed",
            source: "issue.productive_terminal_continuation_recovery", retryOfRunId: parentRunId }, requestedByActorType: "system", requestedByActorId: null,
        });
        expect(run).not.toBeNull();
        await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
        await heartbeat.drainActiveRunExecutions();
        const finished = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id)).then(rows => rows[0]);
        expect(finished?.status).toBe("succeeded");
        expect(captured.has(run!.id)).toBe(true);
        const ctx = captured.get(run!.id)!;
        const taskId = ctx.context.taskId ?? ctx.context.issueId;

        if (adapterType === "hermes_local") {
          expect(typeof ctx.authToken).toBe("string");
          expect(ctx.authToken!.length).toBeGreaterThan(0);
        } else expect(Boolean(ctx.authToken)).toBe(false);
        expect(taskId).toBe(f.issueId);
        expect(ctx.runId).toBe(run!.id);
        if (adapterType === "hermes_local" && wake === "normal") {
          const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
          expect(actions.some(action => action.attemptCount > 0)).toBe(true);
        }
      }
    }, 30_000);
  }

  it("skips local file cleanup for a Hermes gateway run", async () => {
    const f = await seed("hermes_gateway", false);
    const cleanup = vi.spyOn(heartbeatRecovery, "cleanupHermesRunFiles");
    try {
      const run = await heartbeat.wakeup(f.agentId, {
        source: "on_demand", triggerDetail: "manual", reason: "manual",
      });
      await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
      await heartbeat.drainActiveRunExecutions();
      expect(captured.has(run!.id)).toBe(true);
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      cleanup.mockRestore();
    }
  });

  it.skipIf(!process.getuid)("reports a failed sweep without the exception or path", async () => {
    const warn = vi.spyOn(logger, "warn");
    const read = vi.spyOn(fs, "readdir").mockRejectedValueOnce(new Error("CANARY"));
    try {
      await heartbeatRecovery.cleanupHermesRunFiles(db);
      expect(warn.mock.calls).toEqual([[{ failureCount: 1 }, "Hermes run file cleanup failed"]]);
    } finally {
      read.mockRestore();
      warn.mockRestore();
    }
  });

  async function leaveFinishedRunFile() {
    const owner = await seed("hermes_local", false);
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id, companyId: owner.companyId, agentId: owner.agentId, invocationSource: "on_demand", status: "succeeded",
    });
    const token = createLocalAgentJwt(owner.agentId, owner.companyId, "hermes_local", id)!;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-run-"));
    const file = path.join(dir, "run.env");
    await fs.writeFile(file, `export PAPERCLIP_API_KEY='${token}'\nexport PAPERCLIP_RUN_ID='${id}'\n`, { mode: 0o600 });
    return file;
  }

  // Only the cleanup query stalls. Heartbeat admission and execution use the real database.
  function stalledLookup() {
    const rows = Promise.withResolvers<{ id: string; status: string }[]>();
    const where = vi.fn(() => rows.promise);
    const lookupDb = { select: () => ({ from: () => ({ where }) }) } as unknown as typeof db;
    return { lookupDb, where, release: () => rows.resolve([]) };
  }

  it.skipIf(!process.getuid)("starts hermes_local when the cleanup lookup hangs", async () => {
    const next = await seed("hermes_local", false);
    const file = await leaveFinishedRunFile();
    const lookup = stalledLookup();
    const sweep = heartbeatRecovery.cleanupHermesRunFiles;
    const cleanup = vi.spyOn(heartbeatRecovery, "cleanupHermesRunFiles")
      .mockImplementation(() => sweep(lookup.lookupDb, { lookupTimeoutMs: 100 }));
    const warn = vi.spyOn(logger, "warn");
    try {
      const run = await heartbeat.wakeup(next.agentId, {
        source: "on_demand", triggerDetail: "manual", reason: "manual",
      });
      await heartbeat.resumeQueuedRunsForAgent(next.companyId, next.agentId);
      await vi.waitFor(() => expect(captured.has(run!.id)).toBe(true), { timeout: 2000 });
      expect(lookup.where).toHaveBeenCalledOnce();
      await fs.access(file);
      expect(warn.mock.calls.filter(([, message]) => message === "Hermes run file cleanup failed"))
        .toEqual([[{ failureCount: 1 }, "Hermes run file cleanup failed"]]);
    } finally {
      lookup.release();
      cleanup.mockRestore();
      warn.mockRestore();
      await heartbeat.drainActiveRunExecutions();
      await fs.rm(path.dirname(file), { recursive: true, force: true });
    }
  });

  it.skipIf(!process.getuid)("ignores a cleanup lookup that resolves after timeout", async () => {
    const file = await leaveFinishedRunFile();
    const lookup = stalledLookup();
    const warn = vi.spyOn(logger, "warn");
    try {
      const sweep = heartbeatRecovery.cleanupHermesRunFiles(lookup.lookupDb, { lookupTimeoutMs: 50 });
      await vi.waitFor(() => expect(lookup.where).toHaveBeenCalledOnce());
      await new Promise(resolve => setTimeout(resolve, 150));
      lookup.release();
      await sweep;
      await fs.access(file);
      expect(warn.mock.calls).toEqual([[{ failureCount: 1 }, "Hermes run file cleanup failed"]]);
    } finally {
      lookup.release();
      warn.mockRestore();
      await fs.rm(path.dirname(file), { recursive: true, force: true });
    }
  });

  it.skipIf(!process.getuid)("reaps crashed Hermes files on the next run without exposing credentials", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hermes-crash-"));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = root;
    const warnings = vi.spyOn(logger, "warn");
    const errors = vi.spyOn(logger, "error");
    const info = vi.spyOn(logger, "info");
    const debug = vi.spyOn(logger, "debug");
    const original = fs.unlink.bind(fs);
    const unlink = vi.spyOn(fs, "unlink");
    try {
      const owner = await seed("hermes_local", false);
      const next = await seed("hermes_local", false);
      const start = async () => {
        const run = await heartbeat.wakeup(next.agentId, {
          source: "on_demand", triggerDetail: "manual", reason: "manual",
        });
        await heartbeat.resumeQueuedRunsForAgent(next.companyId, next.agentId);
        await heartbeat.drainActiveRunExecutions();
        expect(captured.has(run!.id)).toBe(true);
      };
      await start();
      const leaveFile = async (status?: string) => {
        const id = randomUUID();
        if (status) await db.insert(heartbeatRuns).values({
          id, companyId: owner.companyId, agentId: owner.agentId, invocationSource: "on_demand", status,
        });
        const token = createLocalAgentJwt(owner.agentId, owner.companyId, "hermes_local", id)!;
        const dir = await fs.mkdtemp(path.join(root, "paperclip-hermes-run-"));
        const file = path.join(dir, "run.env");
        await fs.writeFile(file, [
          "export PAPERCLIP_API_URL='CANARY'",
          "export PAPERCLIP_API_KEY='" + token + "'",
          "export PAPERCLIP_RUN_ID='" + id + "'",
        ].join("\n"), { mode: 0o600 });
        return file;
      };
      const done = await leaveFile("succeeded");
      const missing = await leaveFile();
      const active = await leaveFile("running");
      const oldActive = await leaveFile("running");
      const old = new Date(Date.now() - 49 * 60 * 60 * 1000);
      await fs.utimes(oldActive, old, old);
      await fs.utimes(path.dirname(oldActive), old, old);
      const failed = await leaveFile("failed");
      const cancelled = await leaveFile("cancelled");
      const instance = process.env.PAPERCLIP_INSTANCE_ID;
      let foreign: string;
      try {
        process.env.PAPERCLIP_INSTANCE_ID = randomUUID();
        foreign = await leaveFile();
      } finally {
        if (instance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
        else process.env.PAPERCLIP_INSTANCE_ID = instance;
      }
      unlink.mockImplementation(async file => {
        if (file === failed || file === cancelled) throw new Error(await fs.readFile(file, "utf8"));
        return original(file);
      });
      await start();
      await expect(fs.stat(done)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
      await fs.access(active);
      await fs.access(oldActive);
      await fs.access(foreign);
      await fs.access(failed);
      expect(unlink).toHaveBeenCalledWith(failed);
      expect(unlink).toHaveBeenCalledWith(cancelled);
      unlink.mockImplementation(original);
      await start();
      await expect(fs.stat(failed)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(cancelled)).rejects.toMatchObject({ code: "ENOENT" });
      const logs = JSON.stringify([warnings.mock.calls, errors.mock.calls, info.mock.calls, debug.mock.calls],
        (_, value) => value instanceof Error ? value.message : value);
      expect(/CANARY|eyJ[\w-]+\.[\w-]+\.[\w-]+/.test(logs)).toBe(false);
      const cleanupWarnings = warnings.mock.calls.filter(([, message]) => message === "Hermes run file cleanup failed");
      expect(cleanupWarnings).toEqual([[{ failureCount: 2 }, "Hermes run file cleanup failed"]]);
    } finally {
      unlink.mockRestore();
      warnings.mockRestore();
      errors.mockRestore();
      info.mockRestore();
      debug.mockRestore();
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("does not start JWT observation for a taskless Hermes heartbeat", async () => {
    const f = await seed("hermes_local", false);
    const observe = vi.spyOn(runJwtUsage, "observeRunJwt");
    behavior = "silent";
    try {
      const run = await heartbeat.wakeup(f.agentId, {
        source: "on_demand", triggerDetail: "manual", reason: "manual",
      });
      expect(run).not.toBeNull();
      await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
      await heartbeat.drainActiveRunExecutions();
      const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
      expect(captured.has(run!.id)).toBe(true);
      expect(captured.get(run!.id)?.context.issueId).toBeFalsy();
      expect(observe).not.toHaveBeenCalledWith(run!.id);
      expect(finished.status).toBe("succeeded");
    } finally {
      observe.mockRestore();
      behavior = "authenticate";
    }
  }, 30_000);

  it.each([
    ["rejected", "failed"],
    ["rejected with empty message", "failed"],
    ["rejected with empty message after comment", "failed"],
    ["unavailable with empty message", "failed"],
    ["open assignment", "failed"],
    ["comment", "succeeded"],
    ["done", "succeeded"],
    ["reassigned", "succeeded"],
    ["no JWT", "failed"],
    ["gateway", "failed"],
    ["conversation", "failed"],
    ["skill_test", "failed"],
    ["nonzero exit", "failed"],
    ["signal", "failed"],
    ["timeout", "timed_out"],
    ["cancelled", "cancelled"],
  ])("settles Hermes auth self-report with %s as %s", async (scenario, status) => {
    const f = await seed(scenario === "gateway" ? "hermes_gateway" : "hermes_local");
    if (scenario === "skill_test") {
      await db.update(issues).set({ workMode: "skill_test" }).where(eq(issues.id, f.issueId));
    }
    const emptyMessage = scenario.includes("empty message");
    const errorCode = scenario.startsWith("rejected") ? "paperclip_auth_failed" : "paperclip_auth_unavailable";
    behavior = scenario === "no JWT" || scenario === "rejected with empty message" ? "silent" : "authenticate";
    report = async ({ runId }) => {
      if (scenario === "done") {
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
      } else if (scenario === "reassigned") {
        const assigneeAgentId = randomUUID();
        await db.insert(agents).values({
          id: assigneeAgentId, companyId: f.companyId, name: "New assignee", adapterType: "hermes_local", status: "idle",
        });
        await db.update(issues).set({ assigneeAgentId }).where(eq(issues.id, f.issueId));
      } else if (scenario !== "open assignment" && !scenario.endsWith("empty message")) {
        await db.insert(issueComments).values({
          companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, createdByRunId: runId, body: "Progress",
        });
      }
      return {
        errorCode,
        errorMessage: emptyMessage
          ? ""
          : scenario === "rejected"
            ? "Paperclip rejected the run credentials."
            : "Paperclip credentials are unavailable to Hermes tools.",
        exitCode: scenario === "nonzero exit" ? 1 : 0,
        signal: scenario === "signal" ? "SIGTERM" : null,
        timedOut: scenario === "timeout",
        resultJson: { status: scenario === "cancelled" ? "cancelled" : "completed" },
      };
    };
    try {
      const run = await heartbeat.wakeup(f.agentId, {
        source: "on_demand", triggerDetail: "manual", reason: "issue_assigned",
        payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, conversationMode: scenario === "conversation" },
      });
      await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
      await heartbeat.drainActiveRunExecutions();
      const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
      expect(captured.has(run!.id)).toBe(true);
      expect(finished.status).toBe(status);
      if (status === "succeeded") {
        expect(finished.errorCode).toBeNull();
        expect(finished.error).toBeNull();
        expect(finished.resultJson).toMatchObject({
          status: "completed",
          paperclipAuthSelfReportIgnored: {
            errorCode,
            reason: scenario === "comment" ? "run_jwt_used_and_run_commented" : "run_jwt_used_and_assignment_changed",
          },
        });
      } else {
        expect(finished.resultJson?.paperclipAuthSelfReportIgnored).toBeUndefined();
        if (status === "failed") expect(finished.errorCode).toBe(errorCode);
      }
      const events = await db.select().from(activityLog).where(eq(activityLog.runId, run!.id));
      expect(events.some(row => row.action === "heartbeat.paperclip_auth_failed")).toBe(status === "failed");
    } finally {
      report = undefined;
      behavior = "authenticate";
    }
  }, 30_000);

  it.each([
    ["silent", "hermes_local"],
    ["no-secret", "hermes_local"],
    ["reject", "hermes_local"],
    ["reject", "hermes_gateway"],
    ["disposed", "hermes_local"],
  ])("settles %s issue work for %s", async (mode, adapterType) => {
    const f = await seed(adapterType);
    behavior = mode;
    const warn = vi.spyOn(logger, "warn");
    if (mode === "no-secret") vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "");
    try {
      const run = await heartbeat.wakeup(f.agentId, {
        source: "on_demand", triggerDetail: "manual", reason: "issue_assigned",
        payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId },
      });
      await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
      await heartbeat.drainActiveRunExecutions();
      const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
      expect(captured.has(run!.id)).toBe(true);
      if (mode === "disposed") {
        expect(finished.status).toBe("succeeded");
        return;
      }
      if (mode === "no-secret") {
        expect(Boolean(captured.get(run!.id)?.authToken)).toBe(false);
        expect(warn.mock.calls.some(args => String(args[1]).includes("local agent jwt secret missing"))).toBe(true);
      }
      const code = mode === "reject" ? "paperclip_auth_failed" : "paperclip_auth_unavailable";
      expect(finished.status).toBe("failed");
      expect(finished.errorCode).toBe(code);
      expect(classifyContinuationFailure(finished).maxAttempts).toBe(0);
      const events = await db.select().from(activityLog).where(eq(activityLog.runId, run!.id));
      expect(events.some(row => row.action === "heartbeat.paperclip_auth_failed" &&
        row.entityId === f.issueId && row.details?.errorCode === code)).toBe(true);
      const readActions = () => db.select({
        id: issueRecoveryActions.id, cause: issueRecoveryActions.cause, owner: issueRecoveryActions.ownerType,
        attempts: issueRecoveryActions.attemptCount, kind: issueRecoveryActions.kind,
      }).from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      const before = await readActions();
      // Remote execution retains its board reconciliation hold independently of disposition retries.
      if (adapterType === "hermes_gateway") {
        expect(before).toEqual([expect.objectContaining({
          cause: "legacy_execution_requires_reconciliation", kind: "active_run_watchdog", owner: "board",
        })]);
      } else {
        expect(before).toEqual([]);
      }
      const enqueueWakeup = vi.fn(async (_agentId: string) => null);
      await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues();
      expect(enqueueWakeup.mock.calls.some(([id]) => id === f.agentId)).toBe(false);
      expect(await readActions()).toEqual(before);
    } finally {
      warn.mockRestore();
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "test-secret");
      behavior = "authenticate";
    }
  }, 30_000);
});
