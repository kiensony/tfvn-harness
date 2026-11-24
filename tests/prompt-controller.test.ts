import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller } from "../packages/core/src/controller.js";
import { loadConfig } from "../packages/core/src/config.js";
import { Journal } from "../packages/core/src/journal.js";
import { ArtifactStore } from "../packages/core/src/artifacts.js";
import { dispatch } from "../packages/core/src/departments.js";
import { describe } from "../packages/cli/src/output.js";
import type { ModelAdapter, ModelRequest } from "../packages/core/src/model.js";
import { workflowDraft, auditor } from "./helpers/workflow-fixture.js";

async function fixture(interrupt = false) {
  const root = await mkdtemp(join(tmpdir(), "tfvn-prompt-controller-"));
  const journal = new Journal(":memory:");
  const session = journal.createSession(root);
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    capabilities: () => ({
      streaming: true,
      tools: true,
      images: false,
      structuredOutput: false,
    }),
    estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0 }),
    async *stream(request) {
      requests.push(request);
      if (interrupt && requests.length === 1)
        throw new Error("Interrupted inference");
      yield {
        type: "text",
        delta: request.system.includes("WORKFLOW AUTHORING CONTRACT")
          ? JSON.stringify({
              message: "Review the draft",
              workflow: workflowDraft(),
              departments: [auditor()],
              unresolved: [],
            })
          : "Inspected repository",
      };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
  const controller = new Controller({
    repository: root,
    stateRoot: root,
    journal,
    artifacts: new ArtifactStore(join(root, "artifacts")),
    config: loadConfig({
      trusted: {
        prompts: {
          master: "Initial master",
          departments: {
            assistant: "Initial assistant",
            planner: "Initial planner",
          },
        },
      },
    }),
    libraryPath: join(root, "library"),
    trustedConfigPath: join(root, "user.yaml"),
    grants: ["read"],
    mock: true,
    sandbox: {
      identity: "unused",
      available: async () => false,
      run: async () => {
        throw new Error("No commands expected");
      },
    },
    adapter: () => adapter,
  });
  return { root, journal, session, requests, controller };
}

test("controller resumes frozen prompts after settings change and new runs use new prompts", async () => {
  const f = await fixture(true);
  try {
    const interrupted = await f.controller.execute(
      f.session.id,
      "Explain this project",
    );
    assert.equal(interrupted.status, "blocked");
    assert.match(interrupted.summary, /Interrupted inference/);
    assert.match(f.requests[0]!.system, /Initial master/);
    assert.match(f.requests[0]!.system, /Initial assistant/);
    f.controller.options.config.prompts = { master: "Updated personal master" };
    f.controller.options.config.project.prompts = {
      master: "Updated project master",
      departments: { assistant: "Updated assistant" },
    };
    const resumed = await f.controller.execute(f.session.id, "", {
      resume: true,
    });
    assert.equal(resumed.status, "completed", resumed.summary);
    assert.equal(f.requests[1]!.system, f.requests[0]!.system);
    const next = await f.controller.execute(
      f.session.id,
      "Explain this project again",
    );
    assert.equal(next.status, "completed", next.summary);
    assert.match(f.requests[2]!.system, /Updated project master/);
    assert.match(f.requests[2]!.system, /Updated assistant/);
    assert.doesNotMatch(
      f.requests[2]!.system,
      /Initial master|Updated personal master/,
    );
    f.controller.options.config.limits.steps++;
    await assert.rejects(
      f.controller.execute(f.session.id, "", { resume: true }),
      /Configuration changed/,
    );
  } finally {
    f.journal.close();
  }
});

test("runs without customization retain empty prompt snapshot when later settings are added", async () => {
  const f = await fixture(true);
  try {
    delete f.controller.options.config.prompts;
    await f.controller.execute(f.session.id, "Explain this project");
    f.controller.options.config.prompts = { master: "Added later" };
    const resumed = await f.controller.execute(f.session.id, "", {
      resume: true,
    });
    assert.equal(resumed.status, "completed", resumed.summary);
    assert.equal(f.requests[1]!.system, f.requests[0]!.system);
    assert.doesNotMatch(f.requests[1]!.system, /Added later/);
  } finally {
    f.journal.close();
  }
});

test("workflow authoring freezes customization for interrupted turns and refreshes it next turn", async () => {
  const f = await fixture(true);
  try {
    const first = await f.controller.execute(
      f.session.id,
      "/workflow plan release Develop then audit",
    );
    assert.equal(first.status, "blocked", first.summary);
    assert.match(f.requests[0]!.system, /Initial master/);
    assert.match(f.requests[0]!.system, /Initial planner/);
    f.controller.options.config.prompts = {
      master: "New master",
      departments: { planner: "New planner" },
    };
    const resumed = await f.controller.execute(f.session.id, "", {
      resume: true,
    });
    assert.equal(resumed.status, "completed", resumed.summary);
    assert.equal(f.requests[1]!.system, f.requests[0]!.system);
    const next = await f.controller.execute(f.session.id, "Keep those stages");
    assert.equal(next.status, "completed", next.summary);
    assert.match(f.requests[2]!.system, /New master/);
    assert.match(f.requests[2]!.system, /New planner/);
  } finally {
    f.journal.close();
  }
});

test("slash prompt commands save settings without dispatching agents or replacing active run", async () => {
  const f = await fixture();
  try {
    const initial = await f.controller.execute(
      f.session.id,
      "Explain this project",
    );
    const checkpoint = f.journal.checkpoint(f.session.id, "activeRun");
    const saved = await f.controller.execute(
      f.session.id,
      '/prompt set master "Describe @future_agent in plain words"',
    );
    assert.equal(saved.status, "completed", saved.summary);
    assert.match(
      await readFile(join(f.root, "user.yaml"), "utf8"),
      /Describe @future_agent in plain words/,
    );
    assert.equal(
      f.controller.options.config.prompts?.master,
      "Describe @future_agent in plain words",
    );
    assert.equal(f.requests.length, 1);
    assert.ok(
      f.journal
        .events(f.session.id)
        .some(
          (event) =>
            event.type === "prompt.completed" &&
            describe(event)?.includes("Saved master"),
        ),
      "Prompt commands must render feedback without becoming task history",
    );
    assert.deepEqual(
      f.journal.checkpoint(f.session.id, "activeRun"),
      checkpoint,
    );
    assert.equal(
      (await f.controller.execute(f.session.id, "", { resume: true })).id,
      initial.id,
    );
    const routed = dispatch('/prompt set master "Describe @future_agent"');
    assert.equal(routed.command, "prompt");
    assert.deepEqual(routed.departments, []);
    f.journal.acquire(`session:${f.session.id}`, "other");
    await assert.rejects(
      f.controller.execute(f.session.id, "/prompt reset master"),
      /already running/,
    );
    f.journal.release(`session:${f.session.id}`, "other");
    f.controller.options.placement = "cloud";
    await assert.rejects(
      f.controller.execute(f.session.id, "/prompt show"),
      /local/,
    );
  } finally {
    f.journal.close();
  }
});
