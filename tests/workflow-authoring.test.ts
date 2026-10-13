import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller } from "../packages/core/src/controller.js";
import { loadConfig } from "../packages/core/src/config.js";
import { Journal } from "../packages/core/src/journal.js";
import { ArtifactStore } from "../packages/core/src/artifacts.js";
import { workflowDraft, auditor } from "./helpers/workflow-fixture.js";

test("planning mentions never dispatch workers; revisions persist and saving does not execute", async () => {
  const root = await mkdtemp(join(tmpdir(), "tfvn-authoring-"));
  const journal = new Journal(join(root, "sessions.sqlite"));
  const session = journal.createSession(root);
  let plannerCalls = 0;
  const options = {
    repository: root,
    stateRoot: root,
    journal,
    artifacts: new ArtifactStore(join(root, "artifacts")),
    config: loadConfig({}),
    libraryPath: join(root, "library"),
    grants: ["read" as const],
    sandbox: {
      identity: "unavailable",
      available: async () => false,
      run: async () => {
        throw new Error("Must not execute");
      },
    },
    adapter: (role: any) => {
      assert.equal(role.id, "planner");
      return {
        capabilities: () => ({
          streaming: true,
          tools: true,
          images: false,
          structuredOutput: false,
        }),
        estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0 }),
        async *stream() {
          plannerCalls++;
          if (plannerCalls === 1)
            throw new Error("Planner temporarily unavailable");
          yield {
            type: "text" as const,
            delta: JSON.stringify({
              message: "Review the draft",
              workflow: workflowDraft(),
              departments: [auditor()],
              unresolved: plannerCalls === 2 ? ["Approve audit model"] : [],
            }),
          };
          yield {
            type: "usage" as const,
            usage: { inputTokens: 1, outputTokens: 1, cost: 0 },
          };
          yield { type: "finish" as const, reason: "stop" as const };
        },
      };
    },
  };
  let controller = new Controller(options);
  const interrupted = await controller.execute(
    session.id,
    "/workflow plan release @security_auditor after @dev",
  );
  assert.equal(interrupted.status, "blocked");
  assert.match(interrupted.summary, /temporarily unavailable/);
  controller = new Controller(options);
  const planned = await controller.execute(session.id, "", { resume: true });
  assert.equal(planned.status, "completed", planned.summary);
  assert.match(planned.summary, /Required final verification/);
  assert.equal(planned.usage.inputTokens, 1);
  assert.ok(planned.artifacts.length > 0);
  const unsaved = await controller.execute(session.id, "/workflow save");
  assert.equal(unsaved.status, "blocked");
  controller = new Controller(options);
  const revised = await controller.execute(
    session.id,
    "Use @security_auditor with that model",
  );
  assert.equal(revised.status, "completed", revised.summary);
  assert.equal(plannerCalls, 3);
  const saved = await controller.execute(session.id, "/workflow save");
  assert.equal(saved.status, "completed", saved.summary);
  assert.match(saved.summary, /revision 1/);
  assert.equal(plannerCalls, 3);
  assert.equal(journal.checkpoint(session.id, "activeRun"), undefined);
  assert.ok(options.config.departments.security_auditor);
  const reopened = await controller.execute(
    session.id,
    "/workflow plan release",
  );
  assert.equal(reopened.status, "completed", reopened.summary);
  assert.ok(
    journal.events(session.id).some((e) => e.type === "workflow.preview"),
  );
  journal.close();
});

test("workflow dispatcher treats unknown mentions as draft text", async () => {
  const { dispatch } = await import("../packages/core/src/departments.js");
  const result = dispatch(
    "/workflow plan release @future_department after @dev",
  );
  assert.equal(result.owner, "planner");
  assert.deepEqual(result.departments, []);
  assert.equal(result.readonlyHint, true);
});
