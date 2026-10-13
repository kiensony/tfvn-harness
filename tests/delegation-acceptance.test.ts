import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { delegationFixture } from "./helpers/delegation-fixture.js";
import { DelegationTaskStore } from "../packages/core/src/delegation.js";
import { WorkspaceService, git } from "../packages/core/src/workspace.js";
import type {
  ModelAdapter,
  ModelRequest,
  ModelEvent,
} from "../packages/core/src/model.js";

function smallAdapter(onWorker: () => void): ModelAdapter {
  return {
    capabilities: () => ({
      streaming: true,
      tools: true,
      images: false,
      structuredOutput: false,
    }),
    estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0.001 }),
    async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
      if (req.system.includes("ROUTING CONTRACT")) {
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
      } else if (req.system.includes("ASSESSMENT CONTRACT")) {
        yield {
          type: "text",
          delta: JSON.stringify({
            verdict: "approved",
            findings: [],
            summary: "Verified sum implementation and test.",
          }),
        };
      } else if (req.system.includes("You are @dev")) {
        onWorker();
        if (req.messages.at(-1)!.role !== "tool") {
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
          yield {
            type: "text",
            delta: JSON.stringify({
              outcome: "completed",
              summary: "Fixed sum.",
              blockers: [],
            }),
          };
      } else
        yield {
          type: "text",
          delta: "Existing developer tests exercise the change.",
        };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
}

for (const boundary of [
  "before contribution commit",
  "before task acceptance",
  "after commit with stale index",
] as const) {
  test(`resume reconciles interruption ${boundary} without repeating verified worker work`, async () => {
    let workerCalls = 0;
    const ctx = await delegationFixture(smallAdapter(() => workerCalls++));
    const { journal, session, controller } = ctx;
    type Saved = {
      checkpoints: { task_id: string; value: string }[];
      sequence: number;
    };
    let saved: Saved | undefined;
    const capture = () => {
      saved = {
        checkpoints: journal.db
          .prepare("SELECT task_id,value FROM checkpoints WHERE session_id=?")
          .all(session.id) as Saved["checkpoints"],
        sequence: journal.events(session.id).at(-1)?.sequence ?? 0,
      };
    };
    const originalCommit = WorkspaceService.prototype.commit;
    const originalSave = DelegationTaskStore.prototype.save;
    WorkspaceService.prototype.commit = async function (workspace, message) {
      if (
        !saved &&
        boundary !== "before task acceptance" &&
        message.startsWith("TFVN: delegation ")
      )
        capture();
      return originalCommit.call(this, workspace, message);
    };
    DelegationTaskStore.prototype.save = function (record) {
      if (
        !saved &&
        boundary === "before task acceptance" &&
        this.sessionId === session.id &&
        record.status === "accepted"
      )
        capture();
      return originalSave.call(this, record);
    };
    try {
      const first = await controller.execute(session.id, "Fix sum");
      assert.equal(first.status, "completed", first.summary);
      assert.ok(saved, `Expected durable checkpoint ${boundary}`);
      const run = journal.checkpoint<{ id: string }>(session.id, "activeRun")!;
      const accepted = new DelegationTaskStore(journal, session.id, run.id).get(
        "implementation",
      )!;
      assert.equal(accepted.status, "accepted");
      const contribution = accepted.handoff!.contributionCommit;
      assert.ok(contribution);
      const callsBeforeResume = workerCalls;
      // Restore exactly the journal state at the crash boundary, leaving the real
      // Git contribution in place. This models Git succeeding before SQLite saves.
      journal.transaction(() => {
        journal.db
          .prepare("DELETE FROM checkpoints WHERE session_id=?")
          .run(session.id);
        for (const checkpoint of saved!.checkpoints)
          journal.db
            .prepare("INSERT INTO checkpoints VALUES(?,?,?)")
            .run(session.id, checkpoint.task_id, checkpoint.value);
        journal.db
          .prepare("DELETE FROM events WHERE session_id=? AND seq>?")
          .run(session.id, saved!.sequence);
        journal.setStatus(session.id, "paused");
      });
      if (boundary === "after commit with stale index")
        await git(accepted.workspace!.path, [
          "read-tree",
          accepted.inputRevision!,
        ]);
      const resumed = await controller.execute(session.id, "", {
        resume: true,
      });
      assert.equal(resumed.status, "completed", resumed.summary);
      const recovered = new DelegationTaskStore(
        journal,
        session.id,
        run.id,
      ).get("implementation")!;
      assert.equal(recovered.handoff!.contributionCommit, contribution);
      assert.equal(
        workerCalls,
        callsBeforeResume,
        "Worker inference must not repeat",
      );
      assert.equal(
        await readFile(join(resumed.workspace!, "sum.cjs"), "utf8"),
        "module.exports = (a,b) => a+b;\n",
      );
      assert.equal(
        journal.events(session.id).filter((e) => e.type === "task.accepted")
          .length,
        1,
      );
    } finally {
      WorkspaceService.prototype.commit = originalCommit;
      DelegationTaskStore.prototype.save = originalSave;
      journal.close();
    }
  });
}

test("unavailable verification pauses without speculative code repairs and resumes accepted contributions", async () => {
  let workerCalls = 0;
  const ctx = await delegationFixture(smallAdapter(() => workerCalls++));
  const { controller, journal, session } = ctx;
  const run = controller.options.sandbox.run;
  let unavailable = true;
  controller.options.sandbox.run = async (request) => {
    if (unavailable)
      throw new Error("Verification container temporarily unavailable");
    return run(request);
  };
  try {
    const paused = await controller.execute(session.id, "Fix sum");
    assert.ok(["paused", "blocked"].includes(paused.status), paused.summary);
    assert.ok(paused.checks.some((check) => check.status === "unavailable"));
    assert.equal(
      workerCalls,
      2,
      "Unavailable infrastructure must not trigger a code-repair agent",
    );
    const state = journal.checkpoint<{ id: string }>(session.id, "activeRun")!;
    const first = new DelegationTaskStore(journal, session.id, state.id).get(
      "implementation",
    )!;
    assert.equal(first.status, "accepted");
    unavailable = false;
    const resumed = await controller.execute(session.id, "", { resume: true });
    assert.equal(resumed.status, "completed", resumed.summary);
    assert.equal(
      workerCalls,
      2,
      "Verification resumes without rerunning the accepted worker",
    );
    const current = new DelegationTaskStore(journal, session.id, state.id).get(
      "implementation",
    )!;
    assert.equal(
      current.handoff!.contributionCommit,
      first.handoff!.contributionCommit,
    );
    assert.ok(resumed.checks.every((check) => check.status === "passed"));
  } finally {
    journal.close();
  }
});

test("valid dynamic-route filenames survive contribution verification and durable acceptance", async () => {
  const base = smallAdapter(() => {});
  const adapter: ModelAdapter = {
    ...base,
    async *stream(request): AsyncGenerator<ModelEvent> {
      for await (const event of base.stream(request)) {
        yield event;
        if (event.type === "tool_call" && event.call.name === "write")
          yield {
            type: "tool_call",
            call: {
              id: "route",
              name: "write",
              arguments: {
                path: "app/[id]/page.tsx",
                content: "export default function Page() { return null; }\n",
              },
            },
          };
      }
    },
  };
  const { controller, journal, session } = await delegationFixture(adapter);
  try {
    const result = await controller.execute(
      session.id,
      "Fix sum and create a dynamic route",
    );
    assert.equal(result.status, "completed", result.summary);
    const state = journal.checkpoint<{ id: string }>(session.id, "activeRun")!;
    const task = new DelegationTaskStore(journal, session.id, state.id).get(
      "implementation",
    )!;
    assert.equal(task.status, "accepted");
    assert.ok(task.handoff!.changedPaths.includes("app/[id]/page.tsx"));
    assert.match(
      await readFile(join(result.workspace!, "app/[id]/page.tsx"), "utf8"),
      /export default function Page/,
    );
  } finally {
    journal.close();
  }
});
