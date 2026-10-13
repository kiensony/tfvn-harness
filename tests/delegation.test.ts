import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { departments } from "../packages/core/src/departments.js";
import { Journal } from "../packages/core/src/journal.js";
import {
  validateDelegationPlan,
  delegationPlanSchema,
  workerReportSchema,
  DelegationTaskStore,
  delegationTaskProjection,
  type DelegationTask,
  type DelegationTaskRecord,
} from "../packages/core/src/delegation.js";

const usage = { inputTokens: 2, outputTokens: 3, cost: 0.01 };
function task(id = "one", patch: Partial<DelegationTask> = {}): DelegationTask {
  return {
    id,
    department: "dev",
    dependencies: [],
    instructions: "Implement sum",
    criteria: ["AC1"],
    deliverables: ["sum.cjs"],
    verification: ["node sum.test.cjs"],
    allowedPaths: [`src/${id}`],
    ...patch,
  };
}
function plan(tasks = [task()]) {
  return { criteria: [{ id: "AC1", text: "Correct sum" }], tasks };
}
function record(runId = "run-one", assignment = task()): DelegationTaskRecord {
  return { schemaVersion: 1, runId, assignment, status: "queued", usage };
}

test("delegation validates custom writable owners and returns stable ready order", () => {
  const registry = {
    ...departments,
    custom: { ...departments.dev!, id: "custom" },
  };
  const result = validateDelegationPlan(
    plan([
      task("last", { dependencies: ["first"], department: "custom" }),
      task("independent"),
      task("first"),
    ]),
    registry,
  );
  assert.deepEqual(
    result.tasks.map((t) => t.id),
    ["independent", "first", "last"],
  );
  assert.equal(result.tasks[2]!.department, "custom");
  assert.equal(
    validateDelegationPlan(
      plan([task("one", { allowedPaths: ["src/"] })]),
      registry,
    ).tasks[0]!.allowedPaths[0],
    "src",
  );
});

test("delegation rejects duplicate IDs, bad dependencies, unknown criteria and malformed assignments", () => {
  const invalid: unknown[] = [
    {
      ...plan(),
      criteria: [
        { id: "AC1", text: "A" },
        { id: "AC1", text: "B" },
      ],
    },
    plan([task(), task()]),
    plan([task("one", { dependencies: ["missing"] })]),
    plan([
      task("a", { dependencies: ["b"] }),
      task("b", { dependencies: ["a"] }),
    ]),
    plan([task("one", { criteria: ["unknown"] })]),
    plan([task("one", { department: "unknown" })]),
    plan([task("one", { department: "qa" })]),
    plan([task("one", { deliverables: [] })]),
    plan([task("one", { verification: [] })]),
    plan([task("one", { allowedPaths: [] })]),
    plan([task("one", { criteria: [] })]),
    plan([task("../one")]),
    plan([task("one:other")]),
    plan([task("one", { dependencies: ["two", "two"] }), task("two")]),
    plan(Array.from({ length: 25 }, (_, i) => task(String(i)))),
    { ...plan(), surprise: true },
  ];
  for (const value of invalid)
    assert.throws(
      () => validateDelegationPlan(value, departments),
      Error,
      JSON.stringify(value),
    );
  assert.throws(() =>
    validateDelegationPlan(plan(), {
      ...departments,
      dev: { ...departments.dev!, capabilities: ["read"] },
    }),
  );
});

test("planner can serialize the delegation input schema for structured output", () => {
  const schema = z.toJSONSchema(delegationPlanSchema, { io: "input" });
  assert.equal(schema.type, "object");
  assert.ok(schema.properties?.tasks);
});

test("delegation paths reject traversal and ambiguous forms and use component boundaries", () => {
  for (const path of [
    "/src",
    "../src",
    "src/../a",
    "src/./a",
    "./src",
    "src//a",
    "C:/src",
    "C:\\src",
    "\\src",
    "src\\a",
    "",
    " ",
    "src\u0000file",
    "src\nfile",
    "src/*",
  ]) {
    assert.throws(
      () =>
        validateDelegationPlan(
          plan([task("one", { allowedPaths: [path] })]),
          departments,
        ),
      Error,
      JSON.stringify(path),
    );
  }
  assert.doesNotThrow(() =>
    validateDelegationPlan(
      plan([
        task("a", { allowedPaths: ["src"] }),
        task("b", { allowedPaths: ["src-other"] }),
      ]),
      departments,
    ),
  );
});

test("overlapping scopes including repository scope require transitive ancestor ordering", () => {
  for (const scopes of [
    ["src", "src/file.ts"],
    [".", "src"],
    [".", "."],
  ]) {
    const a = task("a", { allowedPaths: [scopes[0]!] });
    const c = task("c", { allowedPaths: [scopes[1]!] });
    assert.throws(
      () => validateDelegationPlan(plan([a, c]), departments),
      /overlap/i,
    );
    assert.doesNotThrow(() =>
      validateDelegationPlan(
        plan([
          a,
          task("b", { dependencies: ["a"], allowedPaths: ["other"] }),
          { ...c, dependencies: ["b"] },
        ]),
        departments,
      ),
    );
  }
});

test("completed worker reports with blockers are rejected", () => {
  assert.throws(() =>
    workerReportSchema.parse({
      outcome: "completed",
      summary: "Done",
      blockers: ["Tests fail"],
    }),
  );
  assert.throws(() =>
    workerReportSchema.parse({
      outcome: "done",
      summary: "Done",
      blockers: [],
    }),
  );
  assert.deepEqual(
    workerReportSchema.parse({
      outcome: "blocked",
      summary: "Need authority",
      blockers: ["Missing execute"],
    }).blockers,
    ["Missing execute"],
  );
});

test("task records and lifecycle events reopen durably and isolate runs", () => {
  const root = mkdtempSync(join(tmpdir(), "tfvn-delegation-"));
  const path = join(root, "journal.sqlite");
  let journal = new Journal(path);
  const session = journal.createSession("/repository");
  const store = new DelegationTaskStore(journal, session.id, "run-one");
  store.save(record());
  const input = {
    prompt: "Implement",
    extra: "Contract",
    context: "Context",
    criteria: plan().criteria,
    dependencyHandoffs: [],
  };
  const running: DelegationTaskRecord = {
    ...record(),
    status: "running",
    workspace: { path: "/worker", branch: "tfvn/worker", base: "base" },
    inputRevision: "base",
    input,
  };
  store.save(running);
  const handoff = {
    taskId: "one",
    department: "dev",
    dependencies: [],
    report: {
      outcome: "completed" as const,
      summary: "No change needed",
      blockers: [],
    },
    inputRevision: "base",
    changedPaths: [],
    evidence: ["artifact:verified"],
    usage,
  };
  store.save({ ...running, status: "accepted", handoff });
  new DelegationTaskStore(journal, session.id, "run-two").save(
    record("run-two"),
  );
  journal.close();
  journal = new Journal(path);
  try {
    const reopened = new DelegationTaskStore(journal, session.id, "run-one");
    assert.equal(reopened.list().length, 1);
    assert.equal(reopened.get("one")!.status, "accepted");
    assert.deepEqual(reopened.get("one")!.input, input);
    assert.deepEqual(reopened.get("one")!.workspace, {
      path: "/worker",
      branch: "tfvn/worker",
      base: "base",
    });
    assert.equal(reopened.get("one")!.acceptedRevision, "base");
    assert.equal(reopened.get("one")!.handoff!.contributionCommit, undefined);
    const events = journal.events(session.id);
    assert.deepEqual(
      events.map((e) => e.type),
      ["task.queued", "task.started", "task.accepted", "task.queued"],
    );
    assert.ok(events.every((e) => e.schemaVersion === 1 && e.taskId === "one"));
    assert.equal(
      (events[2]!.payload as { record: DelegationTaskRecord }).record.runId,
      "run-one",
    );
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("atomic record and event checkpoint rolls back together on event failure", () => {
  const journal = new Journal(":memory:");
  try {
    const session = journal.createSession("/repository");
    const store = new DelegationTaskStore(journal, session.id, "run-one");
    store.save(record());
    journal.db.exec(
      "CREATE TRIGGER reject_started BEFORE INSERT ON events WHEN json_extract(NEW.event,'$.type')='task.started' BEGIN SELECT RAISE(ABORT,'event failure'); END;",
    );
    assert.throws(
      () => store.save({ ...record(), status: "running" }),
      /event failure/,
    );
    assert.equal(store.get("one")!.status, "queued");
    assert.equal(journal.events(session.id).length, 1);
  } finally {
    journal.close();
  }
});

test("record store rejects run mismatches, inconsistent handoffs and changed frozen inputs", () => {
  const journal = new Journal(":memory:");
  try {
    const session = journal.createSession("/repository");
    const store = new DelegationTaskStore(journal, session.id, "run-one");
    assert.throws(() => store.save(record("other")), /run/i);
    assert.throws(
      () => store.save({ ...record(), status: "accepted" }),
      /handoff/i,
    );
    const input = {
      prompt: "Implement",
      extra: "Contract",
      context: "Context",
      criteria: [],
      dependencyHandoffs: [],
    };
    store.save({ ...record(), input });
    assert.throws(
      () =>
        store.save({ ...record(), input: { ...input, prompt: "Different" } }),
      /frozen/i,
    );
    assert.throws(
      () =>
        store.save({
          ...record(),
          assignment: task("one", { instructions: "Different" }),
          input,
        }),
      /assignment/i,
    );
  } finally {
    journal.close();
  }
});

test("store publishes all lifecycle events and validates controller handoff identity and paths", () => {
  const journal = new Journal(":memory:");
  try {
    const session = journal.createSession("/repository");
    const seen: string[] = [];
    const store = new DelegationTaskStore(
      journal,
      session.id,
      "run-one",
      (event) => seen.push(event.type),
    );
    for (const status of [
      "queued",
      "running",
      "interrupted",
      "blocked",
      "failed",
    ] as const)
      store.save({ ...record(), status });
    assert.deepEqual(seen, [
      "task.queued",
      "task.started",
      "task.interrupted",
      "task.blocked",
      "task.failed",
    ]);
    const handoff = {
      taskId: "one",
      department: "dev",
      dependencies: [],
      report: { outcome: "completed" as const, summary: "Done", blockers: [] },
      inputRevision: "base",
      contributionCommit: "commit",
      changedPaths: ["src/one/file"],
      evidence: [],
      usage,
    };
    for (const patch of [
      { taskId: "different" },
      { department: "docs" },
      { dependencies: ["two"] },
      { inputRevision: "different" },
      { changedPaths: ["src/other"] },
      { changedPaths: ["."] },
      { changedPaths: ["../escape"] },
      { contributionCommit: undefined },
      {
        report: {
          outcome: "blocked" as const,
          summary: "Blocked",
          blockers: [],
        },
      },
    ])
      assert.throws(() =>
        store.save({
          ...record(),
          status: "accepted",
          inputRevision: "base",
          handoff: { ...handoff, ...patch },
        }),
      );
    assert.throws(() =>
      store.save({
        ...record(),
        status: "accepted",
        handoff,
        acceptedRevision: "different",
      }),
    );
    assert.throws(() =>
      store.save({ ...record(), usage: { ...usage, cost: -1 } }),
    );
    assert.throws(() =>
      store.save({ ...record(), unknown: true } as DelegationTaskRecord),
    );
    store.save({ ...record(), status: "accepted", handoff });
    assert.equal(store.get("one")!.acceptedRevision, "commit");
    assert.throws(
      () => store.save({ ...record(), status: "interrupted" }),
      /immutable/i,
    );
  } finally {
    journal.close();
  }
});

test("blocked and failed records preserve structured reports on reopen", () => {
  const journal = new Journal(":memory:");
  try {
    const session = journal.createSession("/repository");
    const store = new DelegationTaskStore(journal, session.id, "run-one");
    const report = {
      outcome: "blocked" as const,
      summary: "Cannot run tests",
      blockers: ["Missing execute grant"],
    };
    store.save({ ...record(), status: "blocked", report });
    assert.deepEqual(
      new DelegationTaskStore(journal, session.id, "run-one").get("one")!
        .report,
      report,
    );
    const handoff = {
      taskId: "one",
      department: "dev",
      dependencies: [],
      report: { outcome: "completed" as const, summary: "Done", blockers: [] },
      inputRevision: "base",
      changedPaths: [],
      evidence: [],
      usage,
    };
    assert.throws(() =>
      store.save({ ...record(), status: "accepted", handoff, report }),
    );
  } finally {
    journal.close();
  }
});

test("legacy active run task workspaces remain unknown without a graph", () => {
  const journal = new Journal(":memory:");
  try {
    const session = journal.createSession("/repository");
    journal.saveCheckpoint(session.id, "activeRun", {
      id: "legacy",
      tasks: { dev: { revision: "old" } },
    });
    const projection = delegationTaskProjection(journal, session.id);
    assert.equal(projection.tasks[0]!.id, "dev");
    assert.equal(projection.tasks[0]!.status, "unknown");
  } finally {
    journal.close();
  }
});

test("projection exposes current run statuses, waiting and paused admissions without mixing runs", () => {
  const journal = new Journal(":memory:");
  try {
    const session = journal.createSession("/repository");
    const store = new DelegationTaskStore(journal, session.id, "current");
    store.save(record("current", task("a")));
    store.save({
      ...record("current", task("b", { dependencies: ["a"] })),
      status: "queued",
    });
    new DelegationTaskStore(journal, session.id, "old").save(
      record("old", task("old")),
    );
    journal.saveCheckpoint(session.id, "activeRun", {
      id: "current",
      executionVersion: 2,
    });
    let projection = delegationTaskProjection(journal, session.id);
    assert.equal(projection.executionVersion, 2);
    assert.equal(projection.runId, "current");
    assert.deepEqual(
      projection.tasks.map((t) => t.id),
      ["a", "b"],
    );
    assert.equal(projection.tasks[0]!.owner, "dev");
    assert.match(projection.tasks[1]!.reason!, /waiting.*a/i);
    assert.deepEqual(projection.tasks[0]!.usage, usage);
    journal.setStatus(session.id, "paused");
    projection = delegationTaskProjection(journal, session.id);
    assert.match(projection.tasks[0]!.reason!, /paused/i);
    const a = store.get("a")!;
    store.save({
      ...a,
      status: "accepted",
      handoff: {
        taskId: "a",
        department: "dev",
        dependencies: [],
        report: { outcome: "completed", summary: "Implemented", blockers: [] },
        inputRevision: "base",
        contributionCommit: "commit",
        changedPaths: ["src/a"],
        evidence: [],
        usage,
      },
    });
    assert.equal(
      delegationTaskProjection(journal, session.id).tasks[0]!.acceptedRevision,
      "commit",
    );
  } finally {
    journal.close();
  }
});

test("legacy task graph rows remain explicitly unknown even with old revisions and handoffs", () => {
  const journal = new Journal(":memory:");
  try {
    const session = journal.createSession("/repository");
    journal.saveCheckpoint(session.id, "activeRun", {
      id: "legacy",
      plan: { tasks: [{ id: "dev", department: "dev", dependencies: [] }] },
      tasks: { dev: { revision: "old" } },
      handoffs: { dev: "Done" },
    });
    const projection = delegationTaskProjection(journal, session.id);
    assert.equal(projection.executionVersion, 1);
    assert.equal(projection.tasks[0]!.status, "unknown");
    assert.match(projection.tasks[0]!.reason!, /legacy.*unrecorded/i);
    assert.equal(projection.tasks[0]!.acceptedRevision, undefined);
  } finally {
    journal.close();
  }
});

test("no-op handoffs cannot publish a contribution commit as accepted revision", () => {
  const journal = new Journal(":memory:");
  const session = journal.createSession("/repository");
  const store = new DelegationTaskStore(journal, session.id, "run-one");
  try {
    assert.throws(
      () =>
        store.save({
          ...record(),
          status: "accepted",
          handoff: {
            taskId: "one",
            department: "dev",
            dependencies: [],
            report: {
              outcome: "completed",
              summary: "No change needed",
              blockers: [],
            },
            inputRevision: "input",
            contributionCommit: "unrelated-commit",
            changedPaths: [],
            evidence: ["artifact:verified"],
            usage,
          },
        }),
      /no.op|no changed paths/i,
    );
    assert.equal(store.list().length, 0);
    assert.equal(journal.events(session.id).length, 0);
  } finally {
    journal.close();
  }
});

test("literal route brackets are valid scopes and exact Git paths retain filename characters", () => {
  assert.equal(
    validateDelegationPlan(
      plan([task("route", { allowedPaths: ["app/[id]/page.tsx"] })]),
      departments,
    ).tasks[0]!.allowedPaths[0],
    "app/[id]/page.tsx",
  );
  const journal = new Journal(":memory:");
  const session = journal.createSession("/repository");
  const store = new DelegationTaskStore(journal, session.id, "run-one");
  const paths = ["app/[id]/page.tsx", "notes/summary?.md", "notes/ space .md"];
  try {
    store.save({
      ...record("run-one", task("one", { allowedPaths: ["."] })),
      status: "accepted",
      handoff: {
        taskId: "one",
        department: "dev",
        dependencies: [],
        report: {
          outcome: "completed",
          summary: "Delivered files",
          blockers: [],
        },
        inputRevision: "base",
        contributionCommit: "commit",
        changedPaths: paths,
        evidence: ["verified"],
        usage,
      },
    });
    assert.deepEqual(store.get("one")!.handoff!.changedPaths, paths);
  } finally {
    journal.close();
  }
});
