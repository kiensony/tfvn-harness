import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowLibrary } from "../packages/core/src/workflow-library.js";
import { departments } from "../packages/core/src/departments.js";
import type {
  ModelAdapter,
  ModelEvent,
  ModelRequest,
} from "../packages/core/src/model.js";
import { delegationFixture } from "./helpers/delegation-fixture.js";
import { workflowDraft, auditor } from "./helpers/workflow-fixture.js";

function resolved(draft = workflowDraft()) {
  return {
    criteria: [{ id: "AC1", text: "Sum adds" }],
    stages: draft.stages.map((s) => ({
      id: s.id,
      tasks: s.participants.map((p) => ({
        id: p.id,
        department: p.department.id,
        dependencies: [],
        instructions: p.instructions,
        criteria: ["AC1"],
        deliverables: ["Correct sum"],
        verification: ["regression"],
        allowedPaths: ["."],
      })),
    })),
  };
}
function scripted(
  options: {
    reject?: number;
    malformed?: boolean;
    forbiddenEdit?: boolean;
    draft?: ReturnType<typeof workflowDraft>;
  } = {},
): ModelAdapter {
  let auditCalls = 0;
  return {
    capabilities: () => ({
      streaming: true,
      tools: true,
      images: false,
      structuredOutput: false,
    }),
    estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0.001 }),
    async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
      let value: unknown;
      if (req.system.includes("ROUTING CONTRACT"))
        value = {
          schemaVersion: 1,
          owner: "assistant",
          collaborators: [],
          workflow: "small",
          outcome: "Fix sum",
          scope: "write",
          risks: [],
          placement: "local",
          clarifications: [],
          artifacts: [],
        };
      else if (req.system.includes("WORKFLOW RUN PLAN"))
        value = resolved(options.draft);
      else if (req.system.includes("WORKFLOW GATE")) {
        if (options.forbiddenEdit)
          assert.ok(
            !req.tools.some((t) =>
              ["write", "patch", "remove"].includes(t.name),
            ),
            "validators must not receive editing tools",
          );
        const rejected =
          req.system.includes("@security_auditor") &&
          ++auditCalls <= (options.reject ?? 0);
        value = {
          verdict: rejected ? "changes_requested" : "approved",
          summary: rejected ? "Repair evidence" : "Inspected candidate",
          findings: rejected
            ? [
                {
                  id: "F1",
                  severity: "high",
                  blocking: true,
                  description: "Repair evidence",
                  evidence: ["sum.cjs:1"],
                },
              ]
            : [],
          evidence: ["sum.cjs:1"],
        };
        if (options.malformed) value = "Trust me";
      } else if (req.system.includes("ASSESSMENT CONTRACT"))
        value = {
          verdict: "approved",
          summary: "Verified final candidate",
          findings: [],
        };
      else if (
        req.system.includes("You are @dev") &&
        req.messages.at(-1)?.role !== "tool"
      ) {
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
      } else
        value = {
          outcome: "completed",
          summary: "Prepared and verified",
          blockers: [],
        };
      if (value !== undefined)
        yield {
          type: "text",
          delta: typeof value === "string" ? value : JSON.stringify(value),
        };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
}
async function setup(options: Parameters<typeof scripted>[0] = {}) {
  const f = await delegationFixture(scripted(options));
  const library = new WorkflowLibrary(
    await mkdtemp(join(tmpdir(), "tfvn-custom-lib-")),
  );
  const workflow = await library.save(
    {
      workflow: options.draft ?? workflowDraft(),
      departments: [auditor()],
      unresolved: [],
    },
    departments,
  );
  return { ...f, workflow, library };
}
test("assigned skills reach custom workflow writers and read-only validators", async () => {
  const f = await setup();
  const source = join(f.library.root, "SKILL.md");
  await writeFile(
    source,
    "---\nname: arithmetic\ndescription: Arithmetic guidance\n---\nCheck sum boundaries carefully.\n",
  );
  await f.library.addSkill(source);
  await f.library.assignSkills("dev", ["arithmetic"], departments);
  await f.library.assignSkills("security_auditor", ["arithmetic"], departments);
  const workflow = await f.library.save(
    { workflow: workflowDraft(), departments: [], unresolved: [] },
    departments,
  );
  f.controller.options.libraryPath = f.library.root;
  f.controller.options.config.departments =
    await f.library.registry(departments);
  f.controller.options.config.personalDepartmentIds = ["security_auditor"];
  const adapter = scripted();
  const received = new Set<string>();
  f.controller.options.adapter = (role) => ({
    ...adapter,
    async *stream(req) {
      if (role.id === "dev" || role.id === "security_auditor") {
        assert.match(req.system, /Check sum boundaries carefully/);
        assert.ok(req.tools.some((tool) => tool.name === "skill_read"));
        if (role.id === "security_auditor")
          assert.ok(!req.tools.some((tool) => tool.name === "write"));
        received.add(role.id);
      } else assert.ok(!req.system.includes("Check sum boundaries carefully"));
      yield* adapter.stream(req);
    },
  });
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual([...received].sort(), ["dev", "security_auditor"]);
  f.journal.close();
});
test("custom workflow gates a shared candidate, then completes mandatory final review", async () => {
  const f = await setup({ forbiddenEdit: true });
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  const state = f.journal.checkpoint<any>(f.session.id, "activeRun");
  assert.equal(state.executionVersion, 3);
  const gates = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "workflow.gate")
    .map((e) => e.payload as any);
  assert.equal(gates.length, 2);
  assert.ok(
    gates.every(
      (g) => g.revision === result.revision && g.outcome === "passed",
    ),
  );
  assert.equal(result.reviews[0]?.department, "review");
  assert.match(
    await readFile(join(result.workspace!, "sum.cjs"), "utf8"),
    /a\+b/,
  );
});
test("rejected validation follows saved repair route, reruns gates, and persists exhausted retries", async () => {
  const f = await setup({ reject: 10 });
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
  });
  assert.equal(result.status, "blocked");
  assert.match(result.summary, /retry limit/i);
  const before = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "workflow.gate").length;
  assert.equal(before, 6);
  const resumed = await f.controller.execute(f.session.id, "", {
    resume: true,
  });
  assert.equal(resumed.status, "blocked");
  assert.match(resumed.summary, /retry limit/i);
  assert.equal(
    f.journal.events(f.session.id).filter((e) => e.type === "workflow.gate")
      .length,
    before,
  );
});
test("malformed gate reports block without consuming repair retries", async () => {
  const f = await setup({ malformed: true });
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
  });
  assert.equal(result.status, "blocked");
  assert.match(result.summary, /structured|malformed/i);
  assert.equal(
    f.journal.events(f.session.id).filter((e) => e.type === "workflow.repair")
      .length,
    0,
  );
});

test("repairs rerun successful gates and keep their evidence tied to the attempt", async () => {
  const f = await setup({ reject: 1 });
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  const gates = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "workflow.gate")
    .map((e) => e.payload as any);
  assert.deepEqual(gates.map((g) => g.attempt).sort(), [0, 0, 1, 1]);
  assert.notEqual(
    gates.find((g) => g.attempt === 0 && g.participant === "tests")!.checks[0]
      .id,
    gates.find((g) => g.attempt === 1 && g.participant === "tests")!.checks[0]
      .id,
  );
});
test("pause during validation preserves passed participants and frozen departments on resume", async () => {
  const f = await setup();
  f.controller.options.config.limits.modifyingPerRepo = 1;
  const abort = new AbortController();
  f.controller.options.onEvent = (e) => {
    if (
      e.type === "workflow.gate" &&
      (e.payload as any).participant === "tests"
    )
      abort.abort(new Error("paused"));
  };
  const first = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
    signal: abort.signal,
  });
  assert.equal(first.status, "paused", first.summary);
  assert.ok(first.workspace);
  f.controller.options.config.departments.security_auditor = {
    ...auditor(),
    instructions: "Different future revision",
  };
  f.controller.options.config.personalDepartmentIds = ["security_auditor"];
  f.controller.options.onEvent = undefined;
  const result = await f.controller.execute(f.session.id, "", { resume: true });
  assert.equal(result.status, "completed", result.summary);
  const passed = f.journal
    .events(f.session.id)
    .filter(
      (e) =>
        e.type === "workflow.gate" &&
        (e.payload as any).participant === "tests",
    );
  assert.equal(passed.length, 1);
  const state = f.journal.checkpoint<any>(f.session.id, "activeRun");
  assert.equal(
    state.custom.departments.security_auditor.instructions,
    "Inspect and cite evidence",
  );
});
test("pause entering repair preserves the retry count and starts from the latest candidate", async () => {
  const f = await setup({ reject: 1 });
  const abort = new AbortController();
  f.controller.options.onEvent = (e) => {
    if (e.type === "workflow.repair") abort.abort(new Error("paused"));
  };
  const first = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
    signal: abort.signal,
  });
  assert.equal(first.status, "paused", first.summary);
  const state = f.journal.checkpoint<any>(f.session.id, "activeRun");
  assert.equal(state.custom.retries.validate, 1);
  f.controller.options.onEvent = undefined;
  const result = await f.controller.execute(f.session.id, "", { resume: true });
  assert.equal(result.status, "completed", result.summary);
  const resumed = f.journal.checkpoint<any>(f.session.id, "activeRun");
  assert.equal(
    resumed.custom.attempts.find(
      (a: any) => a.attempt === 1 && a.stage === "develop",
    ).inputRevision,
    first.revision,
  );
  assert.equal(resumed.custom.retries.validate, 1);
});
test("one saved workflow resolves project checks independently in two repositories", async () => {
  const first = await setup();
  const second = await delegationFixture(scripted());
  second.controller.options.config.project.checks = [
    {
      name: "other-project-check",
      command: ["node", "sum.test.cjs"],
      timeoutMs: 300000,
    },
  ];
  for (const [f, name] of [
    [first, "regression"],
    [second, "other-project-check"],
  ] as const) {
    const result = await f.controller.execute(f.session.id, "Fix sum", {
      workflow: first.workflow,
    });
    assert.equal(result.status, "completed", result.summary);
    const gate = f.journal
      .events(f.session.id)
      .find(
        (e) =>
          e.type === "workflow.gate" &&
          (e.payload as any).participant === "tests",
      )!.payload as any;
    assert.equal(gate.checks[0].name, name);
  }
});
test("unavailable gate commands block progression without spending repair retries", async () => {
  const f = await setup();
  const actual = f.controller.options.sandbox.run;
  let unavailable = true;
  f.controller.options.sandbox.run = async (request) => {
    if (unavailable) throw new Error("Check infrastructure down");
    return actual(request);
  };
  const first = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
  });
  assert.equal(first.status, "blocked", first.summary);
  assert.match(first.summary, /unavailable/);
  assert.equal(
    f.journal.events(f.session.id).filter((e) => e.type === "workflow.repair")
      .length,
    0,
  );
  unavailable = false;
  const resumed = await f.controller.execute(f.session.id, "", {
    resume: true,
  });
  assert.equal(resumed.status, "completed", resumed.summary);
});
test("both validators finish before operations, and later stages inherit the integrated candidate", async () => {
  const draft = workflowDraft();
  draft.stages.push({
    id: "operations",
    kind: "work",
    instructions: "Prepare operations locally",
    participants: [
      {
        id: "op",
        department: { id: "op" },
        instructions: "Add operation notes",
      },
      {
        id: "infra",
        department: { id: "infra" },
        instructions: "Add infrastructure notes",
      },
    ],
    onFailure: { action: "pause" },
  });
  const baseAdapter = scripted({ draft });
  const operationAdapter: ModelAdapter = {
    ...baseAdapter,
    async *stream(req) {
      const role = req.system.includes("You are @op")
        ? "op"
        : req.system.includes("You are @infra")
          ? "infra"
          : undefined;
      if (!role) {
        yield* baseAdapter.stream(req);
        return;
      }
      if (req.messages.at(-1)?.role !== "tool") {
        yield {
          type: "tool_call",
          call: { id: "check", name: "read", arguments: { path: "sum.cjs" } },
        };
      } else if (
        !req.messages.some(
          (m) =>
            m.role === "assistant" && m.calls?.some((c) => c.name === "write"),
        )
      ) {
        assert.match(
          String(req.messages.at(-1)?.content),
          /a\+b/,
          "operations must see the development contribution",
        );
        yield {
          type: "tool_call",
          call: {
            id: "notes",
            name: "write",
            arguments: { path: `${role}.txt`, content: "Prepared locally\n" },
          },
        };
      } else
        yield {
          type: "text",
          delta: JSON.stringify({
            outcome: "completed",
            summary: "Prepared locally",
            blockers: [],
          }),
        };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
  const f = await delegationFixture(operationAdapter);
  const lib = new WorkflowLibrary(
    await mkdtemp(join(tmpdir(), "tfvn-ops-lib-")),
  );
  const workflow = await lib.save(
    {
      workflow: draft,
      departments: [
        auditor(),
        { ...departments.devops!, id: "op" },
        { ...departments.devops!, id: "infra" },
      ],
      unresolved: [],
    },
    departments,
  );
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  const events = f.journal.events(f.session.id);
  const opStarted = events.find(
    (e) =>
      e.type === "task.started" &&
      (e.payload as any).record.assignment.department === "op",
  )!;
  const gates = events.filter((e) => e.type === "workflow.gate");
  assert.equal(gates.length, 2);
  assert.ok(gates.every((g) => g.sequence < opStarted.sequence));
  assert.equal(
    await readFile(join(result.workspace!, "op.txt"), "utf8"),
    "Prepared locally\n",
  );
  assert.equal(
    await readFile(join(result.workspace!, "infra.txt"), "utf8"),
    "Prepared locally\n",
  );
});

test("pause during final verification preserves completed checks in the same attempt", async () => {
  const f = await setup();
  const abort = new AbortController();
  f.controller.options.onEvent = (e) => {
    if (
      e.type === "check.completed" &&
      (e.payload as any).name === "regression"
    )
      abort.abort(new Error("paused"));
  };
  const first = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
    signal: abort.signal,
  });
  assert.equal(first.status, "paused", first.summary);
  f.controller.options.onEvent = undefined;
  const result = await f.controller.execute(f.session.id, "", { resume: true });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(
    f.journal
      .events(f.session.id)
      .filter(
        (e) =>
          e.type === "check.completed" &&
          (e.payload as any).name === "regression",
      ).length,
    1,
  );
});
for (const overlap of [false, true])
  test(`writers ${overlap ? "serialize overlapping scopes" : "run independent scopes concurrently"}`, async () => {
    const draft = workflowDraft();
    draft.stages[0]!.participants.push({
      id: "docs",
      department: { id: "docs" },
      instructions: "Document the sum",
    });
    const baseAdapter = scripted({ draft });
    const implementation: ModelAdapter = {
      ...baseAdapter,
      async *stream(req) {
        if (req.system.includes("WORKFLOW RUN PLAN")) {
          const plan = resolved(draft);
          plan.stages[0]!.tasks[0]!.allowedPaths = ["sum.cjs"];
          plan.stages[0]!.tasks[1]!.allowedPaths = overlap
            ? ["."]
            : ["notes.txt"];
          yield { type: "text", delta: JSON.stringify(plan) };
        } else if (req.system.includes("You are @docs")) {
          if (req.messages.at(-1)?.role !== "tool")
            yield {
              type: "tool_call",
              call: {
                id: "notes",
                name: "write",
                arguments: { path: "notes.txt", content: "Sum adds numbers" },
              },
            };
          else
            yield {
              type: "text",
              delta: JSON.stringify({
                outcome: "completed",
                summary: "Documented",
                blockers: [],
              }),
            };
        } else {
          yield* baseAdapter.stream(req);
          return;
        }
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
        };
        yield { type: "finish", reason: "stop" };
      },
    };
    const f = await delegationFixture(implementation);
    const lib = new WorkflowLibrary(
      await mkdtemp(join(tmpdir(), "tfvn-parallel-")),
    );
    const workflow = await lib.save(
      { workflow: draft, departments: [auditor()], unresolved: [] },
      departments,
    );
    const result = await f.controller.execute(f.session.id, "Fix sum", {
      workflow,
    });
    assert.equal(result.status, "completed", result.summary);
    const events = f.journal.events(f.session.id);
    const accepted = events.find(
      (e) =>
        e.type === "task.accepted" &&
        (e.payload as any).record.assignment.id === "dev",
    )!;
    const started = events.find(
      (e) =>
        e.type === "task.started" &&
        (e.payload as any).record.assignment.id === "docs",
    )!;
    assert.equal(started.sequence > accepted.sequence, overlap);
    assert.match(
      await readFile(join(result.workspace!, "sum.cjs"), "utf8"),
      /a\+b/,
    );
    assert.equal(
      await readFile(join(result.workspace!, "notes.txt"), "utf8"),
      "Sum adds numbers",
    );
  });
test("uncertain custom integration blocks resume without replaying accepted workers", async () => {
  const f = await setup();
  const begin = f.journal.beginOperation.bind(f.journal);
  f.journal.beginOperation = (id, hash) => {
    const state = begin(id, hash);
    return id.startsWith("delegation-integration:") ? "uncertain" : state;
  };
  const first = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
  });
  assert.equal(first.status, "blocked");
  assert.match(first.summary, /uncertain integration/i);
  f.journal.beginOperation = begin;
  const modelCalls = f.journal
    .events(f.session.id)
    .filter((e) => e.type === "model.completed").length;
  const result = await f.controller.execute(f.session.id, "", { resume: true });
  assert.equal(result.status, "blocked");
  assert.match(result.summary, /uncertain integration/i);
  assert.equal(
    f.journal.events(f.session.id).filter((e) => e.type === "model.completed")
      .length,
    modelCalls,
  );
});
test("workflow work requires grants and unavailable tools block before work starts", async () => {
  for (const missing of ["edit", "tool"] as const) {
    const f = await setup();
    if (missing === "edit") f.controller.options.grants = ["read", "execute"];
    else
      f.workflow.departments.security_auditor!.tools.push("unavailable_tool");
    const result = await f.controller.execute(f.session.id, "Fix sum", {
      workflow: f.workflow,
    });
    assert.equal(result.status, "blocked");
    assert.match(
      result.summary,
      missing === "edit" ? /permission/i : /unavailable tool/i,
    );
    assert.equal(
      f.journal.events(f.session.id).filter((e) => e.type === "task.started")
        .length,
      0,
    );
  }
});

test("recorded test failures reject a gate even when its department approves", async () => {
  const base = scripted();
  let implementation = 0;
  const adapter: ModelAdapter = {
    ...base,
    async *stream(req) {
      if (
        req.system.includes("You are @dev") &&
        req.messages.at(-1)?.role !== "tool" &&
        ++implementation === 1
      ) {
        yield {
          type: "tool_call",
          call: {
            id: "wrong",
            name: "write",
            arguments: {
              path: "sum.cjs",
              content: "module.exports = (a,b) => a-b;\n",
            },
          },
        };
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
        };
        yield { type: "finish", reason: "stop" };
      } else yield* base.stream(req);
    },
  };
  const f = await delegationFixture(adapter);
  const lib = new WorkflowLibrary(
    await mkdtemp(join(tmpdir(), "tfvn-test-gate-")),
  );
  const workflow = await lib.save(
    { workflow: workflowDraft(), departments: [auditor()], unresolved: [] },
    departments,
  );
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  const gates = f.journal
    .events(f.session.id)
    .filter(
      (e) =>
        e.type === "workflow.gate" &&
        (e.payload as any).participant === "tests",
    )
    .map((e) => e.payload as any);
  assert.deepEqual(
    gates.map((g) => g.outcome),
    ["rejected", "passed"],
  );
  assert.deepEqual(
    gates.map((g) => g.checks[0].status),
    ["failed", "passed"],
  );
  assert.notEqual(gates[0].revision, gates[1].revision);
});
test("custom approvals cannot replace mandatory final reviewers; final repair reruns saved stages", async () => {
  const draft = workflowDraft();
  draft.finalVerification.onFailure = {
    action: "repair",
    stage: "develop",
    retries: 1,
  };
  const base = scripted({ draft });
  let finalReviews = 0;
  const adapter: ModelAdapter = {
    ...base,
    async *stream(req) {
      if (req.system.includes("ASSESSMENT CONTRACT") && ++finalReviews === 1) {
        yield {
          type: "text",
          delta: JSON.stringify({
            verdict: "changes_requested",
            summary: "Need final evidence",
            findings: [
              {
                id: "F1",
                severity: "high",
                blocking: true,
                description: "Need final evidence",
                evidence: ["sum.cjs:1"],
              },
            ],
          }),
        };
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
        };
        yield { type: "finish", reason: "stop" };
      } else yield* base.stream(req);
    },
  };
  const f = await delegationFixture(adapter);
  const lib = new WorkflowLibrary(
    await mkdtemp(join(tmpdir(), "tfvn-final-gate-")),
  );
  const workflow = await lib.save(
    { workflow: draft, departments: [auditor()], unresolved: [] },
    departments,
  );
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(finalReviews, 2);
  assert.equal(
    f.journal.events(f.session.id).filter((e) => e.type === "workflow.gate")
      .length,
    4,
  );
  assert.equal(result.reviews[0]!.verdict, "approved");
});
test("task projection exposes custom stage attempts and their waiting reason", async () => {
  const { delegationTaskProjection } =
    await import("../packages/core/src/delegation.js");
  const f = await setup({ reject: 10 });
  await f.controller.execute(f.session.id, "Fix sum", { workflow: f.workflow });
  const projection = delegationTaskProjection(f.journal, f.session.id);
  assert.equal(projection.executionVersion, 3);
  assert.equal(projection.workflow!.name, "release");
  assert.match(projection.workflow!.waitingReason!, /retry limit/);
  assert.equal(
    projection.tasks.filter((t) => t.stage === "validate").length,
    6,
  );
  assert.ok(
    projection.tasks
      .filter((t) => t.stage === "validate")
      .every((t) => t.usage.inputTokens > 0 && t.inputRevision),
  );
});

test("a blocked advisory cannot erase a failed writer when resuming a partially integrated stage", async () => {
  const draft = workflowDraft();
  draft.stages[0]!.participants.push({
    id: "advice",
    department: { id: "architect" },
    instructions: "Inspect implementation contracts",
  });
  const base = scripted({ draft });
  let offline = true;
  const adapter: ModelAdapter = {
    ...base,
    async *stream(req) {
      if (
        req.system.includes("You are @architect") &&
        req.system.includes("READ-ONLY WORK REPORT") &&
        offline
      ) {
        offline = false;
        throw new Error("Advisory infrastructure unavailable");
      }
      if (
        req.system.includes("You are @dev") &&
        req.messages.at(-1)?.role === "tool"
      ) {
        yield {
          type: "text",
          delta: JSON.stringify({
            outcome: "failed",
            summary: "Implementation could not satisfy assignment",
            blockers: ["Missing behavior"],
          }),
        };
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
        };
        yield { type: "finish", reason: "stop" };
      } else yield* base.stream(req);
    },
  };
  const f = await delegationFixture(adapter);
  const lib = new WorkflowLibrary(
    await mkdtemp(join(tmpdir(), "tfvn-mixed-stage-")),
  );
  const workflow = await lib.save(
    { workflow: draft, departments: [auditor()], unresolved: [] },
    departments,
  );
  const first = await f.controller.execute(f.session.id, "Fix sum", {
    workflow,
  });
  assert.equal(first.status, "blocked");
  assert.match(first.summary, /infrastructure unavailable/);
  const result = await f.controller.execute(f.session.id, "", { resume: true });
  assert.equal(result.status, "blocked");
  assert.match(result.summary, /paused after develop/);
  assert.equal(
    f.journal
      .events(f.session.id)
      .filter(
        (e) =>
          e.type === "workflow.gate" && (e.payload as any).stage === "validate",
      ).length,
    0,
  );
});
for (const where of ["stage", "final"] as const)
  test(`resume retries a blocked ${where} assessment without replaying successful work`, async () => {
    const base = scripted();
    let blocked = false;
    const adapter: ModelAdapter = {
      ...base,
      async *stream(req) {
        if (
          !blocked &&
          (where === "stage"
            ? req.system.includes("WORKFLOW GATE") &&
              req.system.includes("@security_auditor")
            : req.system.includes("ASSESSMENT CONTRACT"))
        ) {
          blocked = true;
          yield {
            type: "text",
            delta: JSON.stringify({
              verdict: "blocked",
              summary: "Evidence service unavailable",
              findings: [],
              ...(where === "stage"
                ? { evidence: ["Evidence service unavailable"] }
                : {}),
            }),
          };
          yield {
            type: "usage",
            usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
          };
          yield { type: "finish", reason: "stop" };
        } else yield* base.stream(req);
      },
    };
    const f = await delegationFixture(adapter);
    const lib = new WorkflowLibrary(
      await mkdtemp(join(tmpdir(), "tfvn-blocked-review-")),
    );
    const workflow = await lib.save(
      { workflow: workflowDraft(), departments: [auditor()], unresolved: [] },
      departments,
    );
    const first = await f.controller.execute(f.session.id, "Fix sum", {
      workflow,
    });
    assert.equal(first.status, "blocked", first.summary);
    const result = await f.controller.execute(f.session.id, "", {
      resume: true,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(
      f.journal.events(f.session.id).filter((e) => e.type === "task.accepted")
        .length,
      1,
    );
    assert.equal(
      f.journal.events(f.session.id).filter((e) => e.type === "workflow.repair")
        .length,
      0,
    );
    if (where === "stage") {
      const { delegationTaskProjection } =
        await import("../packages/core/src/delegation.js");
      assert.equal(
        delegationTaskProjection(f.journal, f.session.id).tasks.find(
          (task) => task.owner === "security_auditor",
        )!.usage.inputTokens,
        2,
      );
    }
  });

test("cloud controllers reject custom execution and planning before model or library activity", async () => {
  const f = await setup();
  f.controller.options.placement = "cloud";
  await assert.rejects(
    f.controller.execute(f.session.id, "Fix sum", { workflow: f.workflow }),
    /workflow.*local/i,
  );
  await assert.rejects(
    f.controller.execute(f.session.id, "/workflow plan release"),
    /workflow.*local/i,
  );
  assert.equal(
    f.journal.events(f.session.id).filter((e) => e.type === "model.started")
      .length,
    0,
  );
});
test("a project check named baseline-tests cannot replace preserved baseline verification", async () => {
  const f = await setup();
  f.controller.options.config.project.checks[0]!.name = "baseline-tests";
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow: f.workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(
    result.checks.filter((c) => c.name === "baseline-tests").length,
    2,
  );
  assert.ok(result.checks.some((c) => c.command[0] === "baseline-tests"));
});

test("plan, revise, save, reopen and execute a workflow with a new personal department", async () => {
  const base = scripted();
  let planning = 0;
  const adapter: ModelAdapter = {
    ...base,
    async *stream(req) {
      if (req.system.includes("WORKFLOW AUTHORING CONTRACT")) {
        planning++;
        yield {
          type: "text",
          delta: JSON.stringify({
            message: "Review the complete workflow",
            workflow: workflowDraft(),
            departments: [auditor()],
            unresolved: planning === 1 ? ["Choose audit instructions"] : [],
          }),
        };
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
        };
        yield { type: "finish", reason: "stop" };
      } else yield* base.stream(req);
    },
  };
  const f = await delegationFixture(adapter);
  f.controller.options.libraryPath = join(f.stateRoot, "personal-library");
  assert.equal(
    (
      await f.controller.execute(
        f.session.id,
        "/workflow plan release @security_auditor after @dev",
      )
    ).status,
    "completed",
  );
  assert.equal(
    (await f.controller.execute(f.session.id, "Use the proposed instructions"))
      .status,
    "completed",
  );
  assert.equal(
    (await f.controller.execute(f.session.id, "/workflow save")).status,
    "completed",
  );
  assert.equal(f.journal.checkpoint(f.session.id, "activeRun"), undefined);
  const shown = await f.controller.execute(
    f.session.id,
    "/workflow show release",
  );
  assert.match(shown.summary, /security_auditor#1/);
  const result = await f.controller.execute(
    f.session.id,
    "/workflow run release Fix sum",
  );
  assert.equal(result.status, "completed", result.summary);
  assert.equal(planning, 2);
});
test("a colliding project check name cannot hide weakened baseline tests", async () => {
  const base = scripted();
  const adapter: ModelAdapter = {
    ...base,
    async *stream(req) {
      if (
        req.system.includes("You are @dev") &&
        req.messages.at(-1)?.role !== "tool"
      ) {
        yield {
          type: "tool_call",
          call: {
            id: "weaken",
            name: "write",
            arguments: {
              path: "sum.test.cjs",
              content: "console.log('pass');\n",
            },
          },
        };
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
        };
        yield { type: "finish", reason: "stop" };
      } else yield* base.stream(req);
    },
  };
  const f = await delegationFixture(adapter);
  f.controller.options.config.project.checks[0]!.name = "baseline-tests";
  const lib = new WorkflowLibrary(join(f.stateRoot, "library"));
  const workflow = await lib.save(
    { workflow: workflowDraft(), departments: [auditor()], unresolved: [] },
    departments,
  );
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow,
  });
  assert.equal(result.status, "blocked");
  assert.ok(
    result.checks.some((c) => c.origin === "baseline" && c.status === "failed"),
  );
  assert.match(
    await readFile(join(result.workspace!, "sum.cjs"), "utf8"),
    /a-b/,
  );
});
test("a project check named independent-qa cannot replace independent acceptance", async () => {
  const base = scripted();
  const adapter: ModelAdapter = {
    ...base,
    async *stream(req) {
      let value: unknown;
      if (req.system.includes("ROUTING CONTRACT"))
        value = {
          schemaVersion: 1,
          owner: "assistant",
          collaborators: [],
          workflow: "feature",
          outcome: "Fix sum",
          scope: "write",
          risks: [],
          placement: "local",
          clarifications: [],
          artifacts: [],
        };
      else if (req.system.includes("QA PLAN CONTRACT"))
        value = {
          cases: [
            { id: "Q1", criterion: "AC1", description: "Sum adds correctly" },
          ],
          files: [
            {
              path: "acceptance.test.js",
              content:
                "const assert = require('node:assert/strict'); assert.equal(require('../../sum.cjs')(2,3),5);",
            },
          ],
        };
      else {
        yield* base.stream(req);
        return;
      }
      yield { type: "text", delta: JSON.stringify(value) };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
  const f = await delegationFixture(adapter);
  f.controller.options.config.project.checks[0]!.name = "independent-qa";
  const lib = new WorkflowLibrary(join(f.stateRoot, "library"));
  const workflow = await lib.save(
    { workflow: workflowDraft(), departments: [auditor()], unresolved: [] },
    departments,
  );
  const result = await f.controller.execute(f.session.id, "Fix sum", {
    workflow,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(
    result.checks.filter((c) => c.name === "independent-qa").length,
    2,
  );
  assert.ok(
    result.checks.some(
      (c) => c.origin === "independent-qa" && c.command.includes("--test"),
    ),
  );
  assert.deepEqual(
    result.reviews.map((r) => r.department),
    ["review", "qa"],
  );
});
