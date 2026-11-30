import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Journal } from "../packages/core/src/journal.js";
import {
  DelegationTaskStore,
  type DelegationTaskRecord,
} from "../packages/core/src/delegation.js";
import { runProcess } from "../packages/core/src/process.js";
import * as output from "../packages/cli/src/output.js";

const cli = resolve("packages/cli/src/main.ts");
const usage = { inputTokens: 2, outputTokens: 3, cost: 0.01 };
function record(
  id: string,
  status: DelegationTaskRecord["status"] = "queued",
  dependencies: string[] = [],
): DelegationTaskRecord {
  return {
    schemaVersion: 1,
    runId: "current",
    assignment: {
      id,
      department: "dev",
      dependencies,
      instructions: "Implement",
      criteria: ["AC1"],
      deliverables: ["source"],
      verification: ["tests"],
      allowedPaths: [`src/${id}`],
    },
    status,
    usage,
  };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tfvn-tasks-"));
  const journal = new Journal(join(root, "sessions.sqlite"));
  const session = journal.createSession(join(root, "deleted-repository"));
  return {
    root,
    journal,
    id: session.id,
    close: () => {
      journal.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
async function invoke(root: string, args: string[]) {
  return runProcess(
    [
      process.execPath,
      "--import",
      "tsx",
      cli,
      ...args,
      "--state",
      root,
      "--config",
      join(root, "missing-settings.yaml"),
    ],
    { timeoutMs: 30000 },
  );
}

test("tasks subprocess shows only current durable records in versioned JSON and shared text", async () => {
  const f = fixture();
  try {
    f.journal.saveCheckpoint(f.id, "activeRun", {
      id: "current",
      executionVersion: 2,
    });
    new DelegationTaskStore(f.journal, f.id, "old").save({
      ...record("old-task"),
      runId: "old",
    });
    const store = new DelegationTaskStore(f.journal, f.id, "current");
    store.save(record("queued", "queued", ["interrupted"]));
    store.save({
      ...record("interrupted", "interrupted"),
      reason: "Provider interrupted",
    });
    store.save({
      ...record("failed", "failed"),
      reason: "Checks failed\u001b[31m",
    });
    store.save({
      ...record("accepted", "accepted"),
      inputRevision: "base-revision",
      handoff: {
        taskId: "accepted",
        department: "dev",
        dependencies: [],
        report: { outcome: "completed", summary: "No changes", blockers: [] },
        inputRevision: "base-revision",
        changedPaths: [],
        evidence: [],
        usage,
      },
    });
    const json = await invoke(f.root, ["tasks", f.id, "--json"]);
    assert.equal(json.exitCode, 0, json.stderr);
    const event = JSON.parse(json.stdout);
    assert.equal(event.schemaVersion, 1);
    assert.equal(event.type, "tasks");
    assert.equal(event.sessionId, f.id);
    assert.equal(event.payload.schemaVersion, 1);
    assert.equal(event.payload.runId, "current");
    assert.deepEqual(
      event.payload.tasks.map((t: any) => t.status),
      ["queued", "interrupted", "failed", "accepted"],
    );
    assert.equal(event.payload.tasks[0].owner, "dev");
    assert.deepEqual(event.payload.tasks[0].dependencies, ["interrupted"]);
    assert.match(event.payload.tasks[0].reason, /Waiting for dependencies/);
    assert.deepEqual(event.payload.tasks[3].usage, usage);
    assert.equal(event.payload.tasks[3].acceptedRevision, "base-revision");
    const text = await invoke(f.root, ["tasks", f.id]);
    assert.equal(text.exitCode, 0, text.stderr);
    assert.match(text.stdout, /queued.*@dev.*queued/);
    assert.match(text.stdout, /Provider interrupted/);
    assert.match(text.stdout, /base-revision/);
    assert.match(text.stdout, /input=2.*output=3.*0.0100/);
    assert.ok(!text.stdout.includes("\u001b"));
    assert.ok(!text.stdout.includes("old-task"));
    const renderer = (output as any).renderTasks;
    assert.equal(typeof renderer, "function");
    assert.equal(text.stdout.trim(), renderer(event.payload));
    assert.equal(output.describe(event), renderer(event.payload));
  } finally {
    f.close();
  }
});

test("tasks labels legacy status and usage unrecorded, and empty sessions clearly", async () => {
  const f = fixture();
  try {
    const empty = await invoke(f.root, ["tasks", f.id]);
    assert.equal(empty.exitCode, 0, empty.stderr);
    assert.match(empty.stdout, /No tasks recorded/);
    f.journal.saveCheckpoint(f.id, "activeRun", {
      id: "legacy",
      graph: [{ id: "dev", department: "dev", dependencies: [] }],
      result: { status: "completed" },
    });
    const text = await invoke(f.root, ["tasks", f.id]);
    assert.equal(text.exitCode, 0, text.stderr);
    assert.match(text.stdout, /unknown/);
    assert.match(text.stdout, /Legacy task status unrecorded/);
    assert.match(text.stdout, /Usage: not recorded/);
    assert.match(text.stdout, /Accepted revision: not recorded/);
    const json = await invoke(f.root, ["tasks", f.id, "--json"]);
    assert.equal(JSON.parse(json.stdout).payload.tasks[0].status, "unknown");
  } finally {
    f.close();
  }
});

test("tasks fails for missing and unknown session IDs without configuration", async () => {
  const f = fixture();
  try {
    const missing = await invoke(f.root, ["tasks"]);
    assert.notEqual(missing.exitCode, 0);
    assert.match(missing.stderr, /tasks requires a session ID/);
    const unknown = await invoke(f.root, ["tasks", "unknown"]);
    assert.notEqual(unknown.exitCode, 0);
    assert.match(unknown.stderr, /Unknown session/);
  } finally {
    f.close();
  }
});
