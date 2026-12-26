import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Store, advance, unavailable, runtimeId, validateConfig, isolationMode, run,
  type Goal, type Model,
} from "../loop/core.js";
import { observeCI, scanForSecrets, pruneWorkspaces, commitAll, deliverRepository } from "../loop/delivery.js";
import { isEngineeringRequest } from "../loop/tui.js";
import { newMission } from "../loop/mission.js";

const models: Model[] = [
  { id: "deepseek/flash", reserveUsd: 0.01, roles: ["build", "review"] },
  { id: "google/flash", reserveUsd: 0.01, roles: ["build", "review"] },
];
const baseConfig = { models, monthlyUsd: 5, objectiveUsd: 1, maxAttempts: 2, timeoutMs: 1000, checks: [["true"]] };
const makeGoal = (over: Partial<Goal> = {}): Goal => ({
  id: "goal", objective: "fix bug", workspace: ".", config: baseConfig as Goal["config"],
  status: "queued", attempts: 0, feedback: "", nextAt: 0, created: Date.now(), ...over,
});

describe("provider classification", () => {
  it("does not cool a provider for ordinary test output", () => {
    for (const text of [
      "test failed: expected 403 to equal 200",
      "AssertionError: response status 503 in integration test",
      "MCP server authentication required for github",
      "Model refused: the provider returned an error in tool output",
      "Build output references rate limiting in docs",
      "legit error: capacity exceeded in array",
    ]) expect(unavailable(text), text).toBe(false);
  });
  it("still recognises a real provider failure", () => {
    for (const text of [
      "HTTP 429 Too Many Requests",
      "status code: 503",
      "429 Too Many Requests",
      "quota exhausted",
      "provider unavailable",
      "ECONNREFUSED",
    ]) expect(unavailable(text), text).toBe(true);
  });
});

describe("runtime fingerprint", () => {
  it("changes when the entrypoint changes on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-runtime-"));
    const original = process.argv[1];
    try {
      const target = join(dir, "forge.js");
      writeFileSync(target, "one");
      process.argv[1] = target;
      const first = runtimeId();
      writeFileSync(target, "two");
      expect(runtimeId()).not.toBe(first);
    } finally {
      process.argv[1] = original;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CI acceptance", () => {
  const target = { repo: "owner/repo", base: "main", branch: "forge-loop/abc", sha: "abc", pr: "https://github.com/owner/repo/pull/1" };
  it("does not accept an all-skipped rollup as verification", async () => {
    const runner = async () => ({ code: 0, timedOut: false, output: JSON.stringify({ headRefOid: "abc", statusCheckRollup: [{ conclusion: "SKIPPED" }, { conclusion: "NEUTRAL" }] }) });
    expect(await observeCI(target, ".", runner as never)).toBe("pending");
  });
  it("accepts a real success alongside skipped checks", async () => {
    const runner = async () => ({ code: 0, timedOut: false, output: JSON.stringify({ headRefOid: "abc", statusCheckRollup: [{ conclusion: "SKIPPED" }, { conclusion: "SUCCESS" }] }) });
    expect(await observeCI(target, ".", runner as never)).toBe("passed");
  });
  it("parses stdout only when stderr carries a warning", async () => {
    const runner = async () => ({ code: 0, timedOut: false, output: "warning on stderr\n" + JSON.stringify({ headRefOid: "abc", statusCheckRollup: [{ conclusion: "SUCCESS" }] }), stdout: JSON.stringify({ headRefOid: "abc", statusCheckRollup: [{ conclusion: "SUCCESS" }] }) });
    expect(await observeCI(target, ".", runner as never)).toBe("passed");
  });
});

describe("policy validation", () => {
  it("reports a friendly error for a non-string model id", () => {
    let error: unknown;
    try { validateConfig({ ...baseConfig, singleProviderPilot: true, models: [{ id: 42, reserveUsd: 0, roles: ["build", "review"] }] } as never); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("Invalid Forge Loop config");
  });
  it("rejects a traversal-shaped model id", () => {
    expect(() => validateConfig({ ...baseConfig, singleProviderPilot: true, models: [{ id: "deepseek/../../etc", reserveUsd: 0, roles: ["build", "review"] }] })).toThrow();
  });
  it("bounds the optional wait and mission ceilings", () => {
    expect(() => validateConfig({ ...baseConfig, maxWaitMs: 1000 })).toThrow();
    expect(() => validateConfig({ ...baseConfig, missionMaxAttempts: 0 })).toThrow();
    expect(validateConfig({ ...baseConfig, maxWaitMs: 60000, missionMaxAttempts: 40 }).missionMaxAttempts).toBe(40);
  });
});

describe("isolation policy", () => {
  it("defaults missions to strict and legacy goals to pilot", () => {
    expect(isolationMode(makeGoal())).toBe("pilot");
    expect(isolationMode(makeGoal({ mission: newMission() }))).toBe("strict");
    expect(isolationMode(makeGoal({ config: { ...baseConfig, isolation: "strict" } as Goal["config"] }))).toBe("strict");
  });
});

describe("secret scanning", () => {
  it("detects a credential added to the staged diff", () => {
    expect(scanForSecrets("+const key = \"AKIAIOSFODNN7EXAMPLE\";")).toBe("AWS access key id");
    expect(scanForSecrets("+  password: \"hunter2hunter2hunter2\"")).toBe("credential assignment");
  });
  it("ignores clean and removed lines", () => {
    expect(scanForSecrets("-const key = \"AKIAIOSFODNN7EXAMPLE\";\n+const value = 1;")).toBeNull();
    expect(scanForSecrets(" context\n+// nothing sensitive")).toBeNull();
  });
});

describe("delivery commit", () => {
  it("does not execute a repository-controlled pre-commit hook", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-hook-"));
    try {
      const init = await run("git", ["init", "-b", "main", dir], dir, 10000);
      expect(init.code).toBe(0);
      mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
      writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      writeFileSync(join(dir, "file.txt"), "content");
      const add = await run("git", ["add", "."], dir, 10000);
      expect(add.code).toBe(0);
      await expect(commitAll(dir, "Forge Loop: test", run)).resolves.toBeUndefined();
      const log = await run("git", ["log", "-1", "--format=%an"], dir, 10000);
      expect(log.stdout?.trim()).toBe("Forge Loop");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("delivery secret gate", () => {
  it("refuses to push a staged credential", async () => {
    const target = { repo: "owner/repo", base: "main", branch: "forge-loop/abc" };
    const runner = async (cmd: string, args: string[]) => {
      let output = "";
      if (cmd === "git") {
        if (args[0] === "branch") output = "forge-loop/abc";
        if (args[0] === "remote") output = "https://github.com/owner/repo";
        if (args[0] === "status") output = "";
        if (args[0] === "diff" && args.includes("--cached") && args.includes("-U0")) output = "+const key = \"AKIAIOSFODNN7EXAMPLE\";";
        else if (args[0] === "diff") output = "src/config.ts";
        if (args[0] === "rev-parse") output = "sha";
        if (args[0] === "rev-list") output = "1";
      }
      return { code: cmd === "gh" ? 1 : 0, timedOut: false, output };
    };
    await expect(deliverRepository(target, ".", "fix bug", runner as never)).rejects.toThrow("Possible secret");
  });
});

describe("workspace retention", () => {
  it("removes abandoned clones but keeps recent ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-prune-"));
    try {
      const oldDir = join(dir, "workspaces", "old");
      const newDir = join(dir, "workspaces", "new");
      mkdirSync(oldDir, { recursive: true });
      mkdirSync(newDir, { recursive: true });
      const past = new Date(Date.now() - 10 * 24 * 3600_000);
      utimesSync(oldDir, past, past);
      pruneWorkspaces(dir);
      expect(existsSync(oldDir)).toBe(false);
      expect(existsSync(newDir)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("store accounting", () => {
  it("releases a reservation for a child that never started", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-store-"));
    try {
      const s = new Store(dir);
      const id = s.reserve(makeGoal(), models[0]);
      expect(id).toBeTruthy();
      s.releaseReservation(id!);
      expect(Number(s.db.prepare("SELECT COUNT(*) c FROM spend").get()?.c)).toBe(0);
      s.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("rolls back a failed read-modify-write", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-update-"));
    try {
      const s = new Store(dir);
      s.put(makeGoal({ status: "blocked" }));
      expect(() => s.update("goal", () => { throw new Error("nope"); })).toThrow("nope");
      expect(s.get("goal").status).toBe("blocked");
      s.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("takes over a lock whose heartbeat has gone stale", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-stale-"));
    try {
      const a = new Store(dir); a.claim();
      a.db.prepare("UPDATE worker SET beat=? WHERE id=1").run(Date.now() - 10 * 60_000);
      const b = new Store(dir);
      expect(() => b.claim()).not.toThrow();
      b.release(); b.db.close(); a.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("wait deadlines", () => {
  it("blocks instead of waiting forever for a provider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-wait-"));
    try {
      const s = new Store(dir);
      const g = makeGoal({ status: "waiting-provider", waitingSince: Date.now() - 5000, config: { ...baseConfig, maxWaitMs: 1000 } as Goal["config"] });
      s.put(g);
      await advance(s, g, async () => ({ code: 1, timedOut: false, output: JSON.stringify({ type: "error", error: "HTTP 429 Too Many Requests" }) }));
      expect(g.status).toBe("blocked");
      expect(g.feedback).toContain("Provider wait exceeded");
      s.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("interruption bookkeeping", () => {
  it("marks a timed-out model call as interrupted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-interrupt-"));
    try {
      const s = new Store(dir);
      const g = makeGoal();
      s.put(g);
      await advance(s, g, async () => ({ code: 0, timedOut: true, output: "" }));
      expect(g.interrupted).toBe(true);
      expect(g.status).toBe("blocked");
      s.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("marks a goal left running by a crashed worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-interrupt2-"));
    try {
      const s = new Store(dir);
      const g = makeGoal({ status: "running" });
      s.put(g);
      await advance(s, g);
      expect(g.status).toBe("blocked");
      expect(g.interrupted).toBe(true);
      s.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("process output separation", () => {
  it("keeps stdout and stderr apart", async () => {
    const script = 'process.stdout.write("out");process.stderr.write("err");';
    const r = await run(process.execPath, ["-e", script], process.cwd(), 5000);
    expect(r.stdout).toBe("out");
    expect(r.stderr).toBe("err");
    expect(r.output).toContain("out");
    expect(r.output).toContain("err");
    expect(r.truncated).toBe(false);
  });
  it("flags truncation without losing the retained tail", async () => {
    const script = 'process.stdout.write("x".repeat(70000));';
    const r = await run(process.execPath, ["-e", script], process.cwd(), 5000);
    expect(r.truncated).toBe(true);
    expect(r.stdout?.length).toBeLessThanOrEqual(64000);
  });
});

describe("request routing", () => {
  it("treats a short imperative as engineering work", () => {
    expect(isEngineeringRequest("Update")).toBe(true);
    expect(isEngineeringRequest("Fix it")).toBe(true);
    expect(isEngineeringRequest("What is the latest news on AI?")).toBe(false);
  });
});
