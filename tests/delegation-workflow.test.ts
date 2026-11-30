import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ModelAdapter,
  ModelEvent,
  ModelRequest,
} from "../packages/core/src/model.js";
import { delegationFixture } from "./helpers/delegation-fixture.js";
import { DelegationTaskStore } from "../packages/core/src/delegation.js";

function adapter(
  report: unknown = {
    outcome: "completed",
    summary: "Fixed sum",
    blockers: [],
  },
): ModelAdapter {
  return {
    capabilities: () => ({
      streaming: true,
      tools: true,
      images: false,
      structuredOutput: false,
    }),
    estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0.001 }),
    async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
      const prompt = String(req.messages[0]?.content);
      if (req.system.includes("ROUTING CONTRACT"))
        yield {
          type: "text",
          delta: JSON.stringify({
            schemaVersion: 1,
            owner: "assistant",
            collaborators: ["dev", "test", "review"],
            workflow: "small",
            outcome: "Correct sum",
            scope: "write",
            risks: [],
            placement: "local",
            clarifications: [],
            artifacts: [],
          }),
        };
      else if (req.system.includes("ASSESSMENT CONTRACT"))
        yield {
          type: "text",
          delta: JSON.stringify({
            verdict: "approved",
            findings: [],
            summary: "Verified",
          }),
        };
      else if (
        req.system.includes("You are @dev") &&
        req.messages.at(-1)?.role !== "tool"
      )
        yield {
          type: "tool_call",
          call: {
            id: "fix",
            name: "write",
            arguments: {
              path: "sum.cjs",
              content: "module.exports = (a,b) => a+b;\n",
            },
          },
        };
      else
        yield {
          type: "text",
          delta: typeof report === "string" ? report : JSON.stringify(report),
        };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
}
test("v2 small workflow verifies a contribution and persists its frozen assignment", async () => {
  const f = await delegationFixture(adapter());
  const result = await f.controller.execute(f.session.id, "Fix sum");
  assert.equal(result.status, "completed", result.summary);
  const run = f.journal.checkpoint<{ id: string }>(f.session.id, "activeRun")!;
  const records = new DelegationTaskStore(
    f.journal,
    f.session.id,
    run.id,
  ).list();
  assert.equal(records.length, 1);
  assert.equal(records[0]!.status, "accepted");
  assert.deepEqual(records[0]!.handoff!.changedPaths, ["sum.cjs"]);
  assert.deepEqual(records[0]!.assignment.criteria, ["AC1"]);
  assert.ok(records[0]!.inputRevision);
  assert.match(
    await readFile(join(result.workspace!, "sum.cjs"), "utf8"),
    /a\+b/,
  );
});
for (const report of [
  "Done",
  { outcome: "blocked", summary: "Missing input", blockers: ["Need input"] },
])
  test(`v2 does not accept ${JSON.stringify(report)}`, async () => {
    const f = await delegationFixture(adapter(report));
    const result = await f.controller.execute(f.session.id, "Fix sum");
    assert.equal(result.status, "blocked");
    const run = f.journal.checkpoint<{ id: string }>(
      f.session.id,
      "activeRun",
    )!;
    const records = new DelegationTaskStore(
      f.journal,
      f.session.id,
      run.id,
    ).list();
    assert.equal(records[0]?.status, "blocked");
    assert.equal(records[0]?.handoff, undefined);
    assert.equal(
      f.journal.events(f.session.id).filter((e) => e.type === "check.started")
        .length,
      0,
    );
  });

import { type DelegationPlan } from "../packages/core/src/delegation.js";
const criteria = [{ id: "AC1", text: "Correct sum" }];
function task(id: string, dependencies: string[], allowedPaths: string[]) {
  return {
    id,
    department: "dev",
    dependencies,
    instructions: `Implement ${id}`,
    criteria: ["AC1"],
    deliverables: [id],
    verification: ["regression"],
    allowedPaths,
  };
}
function featureAdapter(
  plan: DelegationPlan,
  writes: Record<string, Record<string, string>>,
  options: {
    malformed?: string;
    blocked?: string;
    delays?: Record<string, number>;
  } = {},
): ModelAdapter {
  const base = adapter();
  return {
    ...base,
    async *stream(req): AsyncGenerator<ModelEvent> {
      const prompt = String(req.messages[0]?.content);
      let reply: unknown;
      if (req.system.includes("ROUTING CONTRACT"))
        reply = {
          schemaVersion: 1,
          owner: "assistant",
          collaborators: ["dev", "test", "review"],
          workflow: "feature",
          outcome: "Correct sum",
          scope: "write",
          risks: [],
          placement: "local",
          clarifications: [],
          artifacts: [],
        };
      else if (
        req.system.includes('"allowedPaths"') &&
        !req.system.includes("WORKER REPORT")
      )
        reply = plan;
      else if (req.system.includes("QA PLAN CONTRACT"))
        reply = {
          cases: [{ id: "Q1", criterion: "AC1", description: "Correct sum" }],
          files: [
            {
              path: "sum.test.js",
              content:
                "const assert=require('node:assert/strict');assert.equal(require('../../sum.cjs')(2,3),5);",
            },
          ],
        };
      else if (req.system.includes("WORKER REPORT")) {
        const assignment = JSON.parse(
          prompt
            .split("\nAssignment: ")[1]!
            .split("\nAcceptance criteria:")[0]!,
        );
        const id = assignment.id as string;
        if (
          req.messages.at(-1)?.role !== "tool" &&
          Object.keys(writes[id] ?? {}).length
        ) {
          if (options.delays?.[id])
            await new Promise((resolve) =>
              setTimeout(resolve, options.delays![id]),
            );
          for (const [path, content] of Object.entries(writes[id]!))
            yield {
              type: "tool_call",
              call: {
                id: `write-${path}`,
                name: "write",
                arguments: { path, content },
              },
            };
        } else
          reply =
            id === options.malformed
              ? "Done"
              : {
                  outcome: id === options.blocked ? "blocked" : "completed",
                  summary: `Finished ${id}`,
                  blockers: id === options.blocked ? ["Need input"] : [],
                };
      } else {
        yield* base.stream(req);
        return;
      }
      if (reply !== undefined)
        yield {
          type: "text",
          delta: typeof reply === "string" ? reply : JSON.stringify(reply),
        };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
}
test("diamond contributions integrate once in stable order; no-op excludes sibling handoffs", async () => {
  const plan = {
    criteria,
    tasks: [
      task("a", [], ["sum.cjs"]),
      task("b", [], ["b.cjs"]),
      task("c", ["a", "b"], ["c.cjs"]),
      task("d", ["c"], ["."]),
    ],
  };
  const f = await delegationFixture(
    featureAdapter(
      plan,
      {
        a: { "sum.cjs": "module.exports = (a,b) => a+b;\n" },
        b: { "b.cjs": "b\n" },
        c: { "c.cjs": "c\n" },
      },
      { delays: { a: 50 } },
    ),
  );
  const result = await f.controller.execute(f.session.id, "Build correct sum");
  assert.equal(result.status, "completed", result.summary);
  const run = f.journal.checkpoint<{ id: string }>(f.session.id, "activeRun")!;
  const records = new DelegationTaskStore(
    f.journal,
    f.session.id,
    run.id,
  ).list();
  assert.deepEqual(
    records.map((r) => r.status),
    ["accepted", "accepted", "accepted", "accepted"],
  );
  assert.deepEqual(records[0]!.input!.dependencyHandoffs, []);
  assert.deepEqual(records[1]!.input!.dependencyHandoffs, []);
  assert.deepEqual(
    records[2]!.input!.dependencyHandoffs.map((h) => h.taskId),
    ["a", "b"],
  );
  assert.deepEqual(
    records[3]!.input!.dependencyHandoffs.map((h) => h.taskId),
    ["a", "b", "c"],
  );
  assert.equal(records[3]!.handoff!.contributionCommit, undefined);
  const handoffs = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "handoff")
    .map((e) => e.payload as { taskId: string; dependencies: string[] });
  assert.deepEqual(handoffs.find((e) => e.taskId === "impl-c")!.dependencies, [
    `${run.id}:impl-a`,
    `${run.id}:impl-b`,
  ]);
  const { git } = await import("../packages/core/src/workspace.js");
  const log = await git(result.workspace!, ["log", "--reverse", "--format=%s"]);
  assert.ok(log.indexOf(`${run.id}:a`) < log.indexOf(`${run.id}:b`));
  assert.ok(log.indexOf(`${run.id}:b`) < log.indexOf(`${run.id}:c`));
  assert.equal(log.includes(`${run.id}:d`), false);
});
test("out-of-scope addition blocks acceptance and dependency admission", async () => {
  const plan = {
    criteria,
    tasks: [task("a", [], ["sum.cjs"]), task("b", ["a"], ["b.cjs"])],
  };
  const f = await delegationFixture(
    featureAdapter(plan, {
      a: { "sum.cjs": "module.exports=(a,b)=>a+b;\n", "unexpected.txt": "bad" },
    }),
  );
  const result = await f.controller.execute(f.session.id, "Build correct sum");
  assert.equal(result.status, "blocked");
  assert.match(result.summary, /allowedPaths/);
  const run = f.journal.checkpoint<{ id: string }>(f.session.id, "activeRun")!;
  const records = new DelegationTaskStore(
    f.journal,
    f.session.id,
    run.id,
  ).list();
  assert.equal(records[0]!.status, "blocked");
  assert.equal(records[1]!.status, "blocked");
  assert.equal(records[1]!.input, undefined);
});

test("unavailable checks pause without speculative repairs", async () => {
  const f = await delegationFixture(adapter());
  f.controller.options.config.project.checks = [
    {
      name: "missing",
      command: ["tfvn-nonexistent-test-command"],
      timeoutMs: 1000,
    },
  ];
  const result = await f.controller.execute(f.session.id, "Fix sum");
  assert.equal(result.status, "blocked");
  assert.match(result.summary, /unavailable/);
  const handoffs = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "handoff")
    .map((e) => e.payload as { taskId: string });
  assert.equal(
    handoffs.some((h) => h.taskId.startsWith("repair-")),
    false,
  );
});

test("terminal worker failure drains active sibling and accepted work never reruns", async () => {
  const plan = {
    criteria,
    tasks: [
      task("a", [], ["sum.cjs"]),
      task("b", [], ["b.cjs"]),
      task("c", ["a"], ["c.cjs"]),
    ],
  };
  const f = await delegationFixture(
    featureAdapter(
      plan,
      {
        a: { "sum.cjs": "module.exports=(a,b)=>a+b;\n" },
        b: { "b.cjs": "saved" },
      },
      { blocked: "a", delays: { b: 50 } },
    ),
  );
  const first = await f.controller.execute(f.session.id, "Build correct sum");
  assert.equal(first.status, "blocked");
  const run = f.journal.checkpoint<{ id: string }>(f.session.id, "activeRun")!;
  const store = new DelegationTaskStore(f.journal, f.session.id, run.id);
  assert.equal(store.get("a")!.status, "blocked");
  assert.equal(store.get("b")!.status, "accepted");
  assert.equal(store.get("c")!.status, "blocked");
  const before = f.journal
    .events(f.session.id)
    .filter(
      (e) => e.type === "model.started" && e.taskId === `${run.id}:impl-b`,
    ).length;
  await f.controller.execute(f.session.id, "", { resume: true });
  assert.equal(
    f.journal
      .events(f.session.id)
      .filter(
        (e) => e.type === "model.started" && e.taskId === `${run.id}:impl-b`,
      ).length,
    before,
  );
  assert.equal(
    await readFile(join(store.get("b")!.workspace!.path, "b.cjs"), "utf8"),
    "saved",
  );
});

import {
  contributionPaths,
  repairOwners,
} from "../packages/core/src/delegation-workflow.js";
import { git, WorkspaceService } from "../packages/core/src/workspace.js";
import { rename, unlink } from "node:fs/promises";
test("scope verification includes rename source/destination and deletions", async () => {
  const f = await delegationFixture(adapter(), {
    "sum.cjs": "original",
    "sum.test.cjs": "test",
    "deleted.cjs": "gone",
  });
  const service = new WorkspaceService(f.root, join(f.stateRoot, "workspaces"));
  const snap = await service.snapshot({ tracked: "head", untracked: [] });
  const ws = await service.create(snap, "scope");
  await rename(join(ws.path, "sum.cjs"), join(ws.path, "renamed.cjs"));
  await unlink(join(ws.path, "deleted.cjs"));
  const commit = await service.commit(ws, "Rename and delete");
  assert.deepEqual(await contributionPaths(ws.path, snap.commit, commit), [
    "deleted.cjs",
    "renamed.cjs",
    "sum.cjs",
  ]);
});

test("file-specific review repair goes to the contributing department", async () => {
  const plan = {
    criteria,
    tasks: [
      task("a", [], ["sum.cjs"]),
      { ...task("docs", [], ["notes.md"]), department: "docs" },
    ],
  };
  const base = featureAdapter(plan, {
    a: { "sum.cjs": "module.exports=(a,b)=>a+b;\n" },
    docs: { "notes.md": "wrong notes" },
  });
  let reviewed = false;
  const model: ModelAdapter = {
    ...base,
    async *stream(req): AsyncGenerator<ModelEvent> {
      const prompt = String(req.messages[0]?.content);
      if (
        req.system.includes("ASSESSMENT CONTRACT") &&
        req.system.includes("You are @review") &&
        !reviewed
      ) {
        reviewed = true;
        yield {
          type: "text",
          delta: JSON.stringify({
            verdict: "changes_requested",
            summary: "Fix notes",
            findings: [
              {
                id: "F1",
                severity: "high",
                blocking: true,
                description: "Wrong notes",
                file: "notes.md",
                evidence: ["notes.md contains wrong notes"],
              },
            ],
          }),
        };
      } else if (prompt.startsWith("Repair the blocking")) {
        if (!req.system.includes("You are @docs"))
          throw new Error("Repair assigned to wrong department");
        if (req.messages.at(-1)?.role !== "tool")
          yield {
            type: "tool_call",
            call: {
              id: "repair-notes",
              name: "write",
              arguments: { path: "notes.md", content: "Correct notes" },
            },
          };
        else
          yield {
            type: "text",
            delta: JSON.stringify({
              outcome: "completed",
              summary: "Corrected notes",
              blockers: [],
            }),
          };
      } else {
        yield* base.stream(req);
        return;
      }
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
  const f = await delegationFixture(model);
  const result = await f.controller.execute(f.session.id, "Build correct sum");
  assert.equal(result.status, "completed", result.summary);
  assert.equal(
    await readFile(join(result.workspace!, "notes.md"), "utf8"),
    "Correct notes",
  );
  const repairs = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "handoff")
    .map((e) => e.payload as { taskId: string; department: string })
    .filter((e) => e.taskId.startsWith("repair-"));
  assert.deepEqual(
    repairs.map((r) => r.department),
    ["docs"],
  );
});

test("provider interruption resumes runtime checkpoint without replaying completed writes", async () => {
  const base = adapter();
  let interrupted = false;
  const model: ModelAdapter = {
    ...base,
    async *stream(req): AsyncGenerator<ModelEvent> {
      if (
        req.system.includes("WORKER REPORT") &&
        req.messages.at(-1)?.role === "tool" &&
        !interrupted
      ) {
        interrupted = true;
        throw new Error("Provider connection unavailable");
      }
      yield* base.stream(req);
    },
  };
  const f = await delegationFixture(model);
  const first = await f.controller.execute(f.session.id, "Fix sum");
  assert.equal(first.status, "blocked");
  const run = f.journal.checkpoint<{ id: string }>(f.session.id, "activeRun")!;
  const store = new DelegationTaskStore(f.journal, f.session.id, run.id);
  const prior = store.get("implementation")!;
  assert.equal(prior.status, "interrupted");
  assert.ok(prior.usage.inputTokens > 0);
  const second = await f.controller.execute(f.session.id, "", { resume: true });
  assert.equal(second.status, "completed", second.summary);
  assert.deepEqual(store.get("implementation")!.input, prior.input);
  const writes = f.journal
    .events(f.session.id)
    .filter(
      (e) =>
        e.type === "tool.completed" &&
        e.taskId === `${run.id}:impl-implementation`,
    );
  assert.equal(writes.length, 1);
});

import { integrateDelegation } from "../packages/core/src/delegation-workflow.js";
import { writeFile } from "node:fs/promises";
test("integration conflict resolution retains every later contribution", async () => {
  const f = await delegationFixture(adapter());
  const service = new WorkspaceService(f.root, join(f.stateRoot, "workspaces"));
  const snapshot = await service.snapshot({ tracked: "head", untracked: [] });
  const commits: string[] = [];
  for (const [id, path, content] of [
    ["a", "sum.cjs", "first"],
    ["b", "sum.cjs", "second"],
    ["c", "tail.txt", "retained"],
  ]) {
    const ws = await service.create(snapshot, id!);
    await writeFile(join(ws.path, path!), content!);
    commits.push(await service.commit(ws, `Contribution ${id}`));
  }
  const result = await integrateDelegation({
    journal: f.journal,
    sessionId: f.session.id,
    runId: "test-integration",
    service,
    snapshot,
    commits,
    label: "candidate",
    resolve: async (ws, conflicts) => {
      assert.deepEqual(conflicts, ["sum.cjs"]);
      await writeFile(join(ws.path, "sum.cjs"), "resolved");
    },
  });
  assert.equal(
    await readFile(join(result.workspace.path, "sum.cjs"), "utf8"),
    "resolved",
  );
  assert.equal(
    await readFile(join(result.workspace.path, "tail.txt"), "utf8"),
    "retained",
  );
  await service.assertClean(result.workspace);
});

test("integration lease loss stops further mutation after conflict resolution", async () => {
  const f = await delegationFixture(adapter());
  const service = new WorkspaceService(f.root, join(f.stateRoot, "workspaces"));
  const snapshot = await service.snapshot({ tracked: "head", untracked: [] });
  const commits: string[] = [];
  for (const content of ["first", "second"]) {
    const ws = await service.create(snapshot, "source");
    await writeFile(join(ws.path, "sum.cjs"), content);
    commits.push(await service.commit(ws, content));
  }
  let candidate: string | undefined;
  const originalRenew = f.journal.renew.bind(f.journal);
  let lost = false;
  f.journal.renew = (key, owner, ...rest) =>
    key.startsWith("integration:") && lost
      ? false
      : originalRenew(key, owner, ...rest);
  await assert.rejects(
    integrateDelegation({
      journal: f.journal,
      sessionId: f.session.id,
      runId: "lease-test",
      service,
      snapshot,
      commits,
      label: "candidate",
      resolve: async (ws) => {
        candidate = ws.path;
        await writeFile(join(ws.path, "sum.cjs"), "resolved");
        lost = true;
      },
    }),
    /lease/i,
  );
  assert.equal(
    (await git(candidate!, ["log", "-1", "--format=%s"])).trim(),
    "first",
  );
});

test("multiple repair owners receive only their findings and scoped assignments", async () => {
  const plan = {
    criteria,
    tasks: [
      task("a", [], ["sum.cjs"]),
      { ...task("docs", [], ["notes.md"]), department: "docs" },
    ],
  };
  const base = featureAdapter(plan, {
    a: { "sum.cjs": "module.exports=(a,b)=>a+b;\n" },
    docs: { "notes.md": "wrong notes" },
  });
  let reviewed = false;
  const model: ModelAdapter = {
    ...base,
    async *stream(req): AsyncGenerator<ModelEvent> {
      const prompt = String(req.messages[0]?.content);
      if (
        req.system.includes("ASSESSMENT CONTRACT") &&
        req.system.includes("You are @review") &&
        !reviewed
      ) {
        reviewed = true;
        yield {
          type: "text",
          delta: JSON.stringify({
            verdict: "changes_requested",
            summary: "Fix both",
            findings: [
              {
                id: "DEV-FINDING",
                severity: "high",
                blocking: true,
                description: "Document the addition expression",
                file: "sum.cjs",
                evidence: ["sum.cjs"],
              },
              {
                id: "DOCS-FINDING",
                severity: "high",
                blocking: true,
                description: "Correct the notes",
                file: "notes.md",
                evidence: ["notes.md"],
              },
            ],
          }),
        };
      } else if (prompt.startsWith("Repair the blocking")) {
        const docs = req.system.includes("You are @docs");
        assert.ok(prompt.includes(docs ? "DOCS-FINDING" : "DEV-FINDING"));
        assert.equal(
          prompt.includes(docs ? "DEV-FINDING" : "DOCS-FINDING"),
          false,
          "Unrelated finding leaked into repair prompt",
        );
        assert.ok(
          prompt.includes('"allowedPaths"'),
          "Repair must receive scoped assignment",
        );
        if (req.messages.at(-1)?.role !== "tool")
          yield {
            type: "tool_call",
            call: {
              id: "repair",
              name: "write",
              arguments: docs
                ? { path: "notes.md", content: "Correct notes" }
                : {
                    path: "sum.cjs",
                    content:
                      "// Add both inputs.\nmodule.exports=(a,b)=>a+b;\n",
                  },
            },
          };
        else
          yield {
            type: "text",
            delta: JSON.stringify({
              outcome: "completed",
              summary: "Repaired assigned finding",
              blockers: [],
            }),
          };
      } else {
        yield* base.stream(req);
        return;
      }
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
  const f = await delegationFixture(model);
  const result = await f.controller.execute(f.session.id, "Build correct sum");
  assert.equal(result.status, "completed", result.summary);
  assert.equal(
    await readFile(join(result.workspace!, "notes.md"), "utf8"),
    "Correct notes",
  );
  assert.match(
    await readFile(join(result.workspace!, "sum.cjs"), "utf8"),
    /Add both inputs/,
  );
});

test("a contribution changing after commit intent cannot be accepted", async () => {
  const plan = { criteria, tasks: [task("a", [], ["sum.cjs"])] };
  const f = await delegationFixture(
    featureAdapter(plan, { a: { "sum.cjs": "module.exports=(a,b)=>a+b;\n" } }),
  );
  const original = WorkspaceService.prototype.commit;
  WorkspaceService.prototype.commit = async function (workspace, message) {
    if (message.startsWith("TFVN: delegation "))
      await writeFile(
        join(workspace.path, "outside.txt"),
        "Concurrent unreviewed mutation",
      );
    return original.call(this, workspace, message);
  };
  try {
    const result = await f.controller.execute(
      f.session.id,
      "Build correct sum",
    );
    assert.equal(result.status, "blocked", result.summary);
    const run = f.journal.checkpoint<{ id: string }>(
      f.session.id,
      "activeRun",
    )!;
    const record = new DelegationTaskStore(f.journal, f.session.id, run.id).get(
      "a",
    )!;
    assert.equal(record.status, "blocked");
    assert.equal(record.handoff, undefined);
  } finally {
    WorkspaceService.prototype.commit = original;
  }
});

test("unavailable verification after owner repair resumes the repaired candidate without new repairs", async () => {
  const plan = {
    criteria,
    tasks: [
      task("a", [], ["sum.cjs"]),
      { ...task("docs", [], ["notes.md"]), department: "docs" },
    ],
  };
  const base = featureAdapter(plan, {
    a: { "sum.cjs": "module.exports=(a,b)=>a+b;\n" },
    docs: { "notes.md": "wrong notes" },
  });
  let reviewed = false;
  const model: ModelAdapter = {
    ...base,
    async *stream(req): AsyncGenerator<ModelEvent> {
      const prompt = String(req.messages[0]?.content);
      if (
        req.system.includes("ASSESSMENT CONTRACT") &&
        req.system.includes("You are @review") &&
        !reviewed
      ) {
        reviewed = true;
        yield {
          type: "text",
          delta: JSON.stringify({
            verdict: "changes_requested",
            summary: "Fix notes",
            findings: [
              {
                id: "F1",
                severity: "high",
                blocking: true,
                description: "Wrong notes",
                file: "notes.md",
                evidence: ["notes.md"],
              },
            ],
          }),
        };
      } else if (prompt.startsWith("Repair the blocking")) {
        assert.ok(
          req.system.includes("You are @docs"),
          "Unavailable verification started an unrelated developer repair",
        );
        if (req.messages.at(-1)?.role !== "tool")
          yield {
            type: "tool_call",
            call: {
              id: "repair-notes",
              name: "write",
              arguments: { path: "notes.md", content: "Correct notes" },
            },
          };
        else
          yield {
            type: "text",
            delta: JSON.stringify({
              outcome: "completed",
              summary: "Corrected notes",
              blockers: [],
            }),
          };
      } else {
        yield* base.stream(req);
        return;
      }
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
  const f = await delegationFixture(model);
  const originalRun = f.controller.options.sandbox.run;
  let unavailable = false;
  f.controller.options.sandbox.run = async (request) => {
    if (
      !unavailable &&
      (await readFile(join(request.workspace, "notes.md"), "utf8").catch(
        () => "",
      )) === "Correct notes"
    ) {
      unavailable = true;
      throw new Error("Verification service temporarily unavailable");
    }
    return originalRun(request);
  };
  const first = await f.controller.execute(f.session.id, "Build correct sum");
  assert.equal(first.status, "blocked");
  assert.match(first.summary, /unavailable/);
  const resumed = await f.controller.execute(f.session.id, "", {
    resume: true,
  });
  assert.equal(resumed.status, "completed", resumed.summary);
  assert.equal(resumed.revision, first.revision);
  const repairs = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "handoff")
    .map((e) => e.payload as { taskId: string; department: string })
    .filter((e) => e.taskId.startsWith("repair-"));
  assert.deepEqual(
    repairs.map((e) => e.department),
    ["docs"],
  );
});
