import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  HOME_CONTROL_DIR_NAME,
  HOME_CONTROL_OWNER_FILE,
  HOME_CONTROL_RUN_DIR_NAME,
} from "../../src/adapters/node/home/home-lease.ts";
import {
  HOME_LOCK_DIR_NAME,
  HOME_LOCK_OWNER_FILE,
} from "../../src/adapters/node/home/home-operation-lock.ts";
import { WORKBENCH_JOBS_DIR_NAME } from "../../src/adapters/node/maintenance/workbench-jobs.ts";

const root = dirname(fileURLToPath(new URL("..", import.meta.url)));
const cliEntry = join(root, "packages", "doctor", "src", "index.ts");
const temps: string[] = [];

after(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function runDoctor(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, ["--import", "tsx", cliEntry, ...args], {
      cwd: root,
      env: { ...process.env },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
  });
}

function jsonOf(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function seedHome(home: string, settings: string): void {
  mkdirSync(join(home, "profiles", "web"), { recursive: true });
  mkdirSync(join(home, "profiles", "coding"), { recursive: true });
  writeFileSync(join(home, "profiles", "web", "cordis.patch.yml"), "web\n");
  writeFileSync(join(home, "profiles", "coding", "cordis.patch.yml"), "coding\n");
  writeFileSync(join(home, "settings.yaml"), settings);
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", "chat.jsonl"), "session-a\n");
}

function writeQueuedJob(home: string, id: string): void {
  const dir = join(home, HOME_CONTROL_DIR_NAME, WORKBENCH_JOBS_DIR_NAME);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.json`),
    `${JSON.stringify({
      schemaVersion: 1,
      id,
      requestId: id,
      kind: "space.start",
      command: { kind: "space.start", spaceId: "coding" },
      commandCanonical: "space.start:coding",
      status: "queued",
      phase: "queued",
      message: "",
      affectedSpaceIds: ["coding"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      canCancel: true,
    }, null, 2)}\n`,
  );
}

function writePlan(
  home: string,
  id: string,
  command: Record<string, unknown>,
  status = "running",
): void {
  const dir = join(home, HOME_CONTROL_DIR_NAME, "plans");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.json`),
    `${JSON.stringify({
      schemaVersion: 1,
      id,
      public: { id, kind: command.kind, title: "plan", fingerprint: "fp", expiresAt: "2026-01-01T00:05:00.000Z", changes: [] },
      command,
      fingerprint: "fp",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:05:00.000Z",
      status,
    }, null, 2)}\n`,
  );
}

function writeToolchain(
  home: string,
  fields: Record<string, unknown>,
): void {
  mkdirSync(join(home, HOME_CONTROL_DIR_NAME), { recursive: true });
  writeFileSync(
    join(home, HOME_CONTROL_DIR_NAME, "toolchain.json"),
    `${JSON.stringify({ version: 1, boundAt: "2026-01-01T00:00:00.000Z", ...fields }, null, 2)}\n`,
  );
}

function writeRunningPluginJob(home: string, id: string, planId = "plan-plugin-1"): void {
  const dir = join(home, HOME_CONTROL_DIR_NAME, WORKBENCH_JOBS_DIR_NAME);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.json`),
    `${JSON.stringify({
      schemaVersion: 1,
      id,
      requestId: id,
      kind: "plan.execute",
      command: { kind: "plan.execute", planId },
      commandCanonical: `plan.execute:${planId}`,
      status: "running",
      phase: "mutating",
      message: "",
      affectedSpaceIds: ["coding"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      canCancel: false,
    }, null, 2)}\n`,
  );
}

test("recover unlock and rollback are unsupported and leave Home bytes", async () => {
  const home = tempDir("dsh-wb-doctor-unsup-");
  seedHome(home, "preserve\n");
  const before = readFileSync(join(home, "settings.yaml"), "utf8");
  for (const command of ["unlock", "recover", "rollback"] as const) {
    const result = await runDoctor([command, "--home", home]);
    assert.equal(result.code, 7, command);
    assert.equal(jsonOf(result.stdout).code, "UNSUPPORTED");
  }
  assert.equal(readFileSync(join(home, "settings.yaml"), "utf8"), before);
});

test("ROOT doctor does not settle an abandoned package receipt or invent a runtime pointer", async () => {
  const home = tempDir("dsh-wb-package-doctor-");
  seedHome(home, "preserve\n");
  const planId = "11111111-1111-4111-8111-111111111111";
  writePlan(home, planId, { kind: "workbench.upgrade", catalogId: "bundled-workbench", version: "0.2.0" });
  writeRunningPluginJob(home, "package-abandoned", planId);
  const receipts = join(home, HOME_CONTROL_DIR_NAME, "workbench-upgrade-receipts");
  mkdirSync(receipts, { recursive: true });
  writeFileSync(join(receipts, `${planId}.json`), JSON.stringify({
    schemaVersion: 1, planId, outcome: "abandoned", rolledBack: false, at: new Date().toISOString(),
  }));
  const jobPath = join(home, HOME_CONTROL_DIR_NAME, WORKBENCH_JOBS_DIR_NAME, "package-abandoned.json");
  const beforeJob = readFileSync(jobPath);
  const result = await runDoctor(["recover", "--home", home]);
  assert.equal(result.code, 7);
  assert.equal(jsonOf(result.stdout).code, "UNSUPPORTED");
  assert.deepEqual(readFileSync(jobPath), beforeJob);
  assert.equal(readFileSync(join(home, "settings.yaml"), "utf8"), "preserve\n");
});

test("read-only doctor does not write Home, jobs, or locks", async () => {
  const home = tempDir("dsh-wb-doctor-ro-");
  seedHome(home, "keep\n");
  writeQueuedJob(home, "job-queued-1");
  mkdirSync(join(home, HOME_LOCK_DIR_NAME));
  writeFileSync(
    join(home, HOME_LOCK_DIR_NAME, HOME_LOCK_OWNER_FILE),
    `${JSON.stringify({ pid: process.pid, nonce: "live", startedAt: new Date().toISOString(), label: "hold" })}\n`,
  );
  const jobPath = join(home, HOME_CONTROL_DIR_NAME, WORKBENCH_JOBS_DIR_NAME, "job-queued-1.json");
  const beforeJob = readFileSync(jobPath, "utf8");
  const beforeLock = readFileSync(join(home, HOME_LOCK_DIR_NAME, HOME_LOCK_OWNER_FILE), "utf8");
  const result = await runDoctor(["doctor", "--home", home]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = jsonOf(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(readFileSync(jobPath, "utf8"), beforeJob);
  assert.equal(readFileSync(join(home, HOME_LOCK_DIR_NAME, HOME_LOCK_OWNER_FILE), "utf8"), beforeLock);
  assert.equal(existsSync(join(home, HOME_CONTROL_DIR_NAME, HOME_CONTROL_RUN_DIR_NAME)), false);
  assert.doesNotMatch(result.stdout, /token|cookie|credentials|settings\.yaml/i);
  const jobs = body.jobs as { unfinished?: number };
  assert.equal(jobs.unfinished, 1);
});

test("live lock and live instance are not killed and recover is unsupported", async () => {
  const home = tempDir("dsh-wb-doctor-live-");
  seedHome(home, "live-home\n");
  mkdirSync(join(home, HOME_LOCK_DIR_NAME));
  writeFileSync(
    join(home, HOME_LOCK_DIR_NAME, HOME_LOCK_OWNER_FILE),
    `${JSON.stringify({ pid: process.pid, nonce: "live", startedAt: new Date().toISOString(), label: "hold" })}\n`,
  );
  const instances = join(home, HOME_CONTROL_DIR_NAME, "instances");
  mkdirSync(instances, { recursive: true });
  writeFileSync(
    join(instances, "coding.json"),
    `${JSON.stringify({
      version: 1,
      spaceId: "coding",
      pid: process.pid,
      startedAt: new Date().toISOString(),
      port: 9,
      generation: 1,
      origin: "http://127.0.0.1:9",
    })}\n`,
  );
  const beforeLock = readFileSync(join(home, HOME_LOCK_DIR_NAME, HOME_LOCK_OWNER_FILE));
  const inspect = await runDoctor(["doctor", "--home", home]);
  assert.equal(inspect.code, 0, inspect.stdout + inspect.stderr);
  const recover = await runDoctor(["recover", "--home", home]);
  assert.equal(recover.code, 7);
  assert.equal(jsonOf(recover.stdout).code, "UNSUPPORTED");
  assert.deepEqual(readFileSync(join(home, HOME_LOCK_DIR_NAME, HOME_LOCK_OWNER_FILE)), beforeLock);
  assert.equal(existsSync(join(instances, "coding.json")), true);
  assert.doesNotThrow(() => process.kill(process.pid, 0));
});

test("ambiguous control ownership is not stolen", async () => {
  const home = tempDir("dsh-wb-doctor-amb-");
  seedHome(home, "amb\n");
  mkdirSync(join(home, HOME_CONTROL_DIR_NAME, HOME_CONTROL_RUN_DIR_NAME), { recursive: true });
  const owner = join(home, HOME_CONTROL_DIR_NAME, HOME_CONTROL_RUN_DIR_NAME, HOME_CONTROL_OWNER_FILE);
  writeFileSync(owner, "not-json\n");
  const inspect = await runDoctor(["doctor", "--home", home]);
  assert.equal(inspect.code, 0, inspect.stdout + inspect.stderr);
  const result = await runDoctor(["recover", "--home", home]);
  assert.equal(result.code, 7);
  assert.equal(jsonOf(result.stdout).code, "UNSUPPORTED");
  assert.equal(readFileSync(owner, "utf8"), "not-json\n");
});

test("doctor reports plugin mutation and missing roots without guessing app data", async () => {
  const home = tempDir("dsh-wb-doctor-plug-");
  seedHome(home, "p\n");
  mkdirSync(join(home, HOME_CONTROL_DIR_NAME), { recursive: true });
  writeFileSync(
    join(home, HOME_CONTROL_DIR_NAME, "plugin-mutation.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      phase: "failed",
      spaceIds: ["space-coding"],
      expected: [{ spaceId: "space-coding", action: "install", packageName: "demo" }],
      startedAt: "2026-01-01T00:00:00.000Z",
    })}\n`,
  );
  writeFileSync(
    join(home, HOME_CONTROL_DIR_NAME, "toolchain.json"),
    `${JSON.stringify({ version: 1, bin: "C:\\\\missing\\\\bin.js", nodeExe: "C:\\\\missing\\\\node.exe", dshVersion: "0.1.5-rc.1", boundAt: "2026-01-01T00:00:00.000Z" })}\n`,
  );
  const result = await runDoctor(["doctor", "--home", home]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = jsonOf(result.stdout);
  const plugin = (body.journals as { pluginMutation: { present: boolean; writeBlocked?: boolean } }).pluginMutation;
  assert.equal(plugin.present, true);
  assert.equal(plugin.writeBlocked, false);
  const findings = body.findings as string[];
  assert.ok(findings.some((row) => /plugin mutation evidence is present/i.test(row)));
  assert.equal(findings.some((row) => /rollback|restore/i.test(row)), false);
  assert.ok(findings.some((row) => /not guessed/i.test(row)));
  assert.doesNotMatch(result.stdout, /AppData|appuserdata/i);
  assert.equal(existsSync(join(home, HOME_CONTROL_DIR_NAME, "plugin-mutation.json")), true);
});
