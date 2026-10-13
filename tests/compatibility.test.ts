import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller } from "../packages/core/src/controller.js";
import { Journal } from "../packages/core/src/journal.js";
import { ArtifactStore } from "../packages/core/src/artifacts.js";
import { loadConfig } from "../packages/core/src/config.js";
import type { ModelRequest, ModelEvent } from "../packages/core/src/model.js";

async function fixture() {
  const frozen = JSON.parse(
    await readFile(
      new URL("./fixtures/legacy-checkpoints.json", import.meta.url),
      "utf8",
    ),
  );
  const journal = new Journal(":memory:");
  journal.createSession(frozen.repository, frozen.sessionId);
  const stateRoot = await mkdtemp(join(tmpdir(), "tfvn-compat-"));
  const requests: { system: string; messages: unknown }[] = [];
  const options = {
    repository: frozen.repository,
    stateRoot,
    journal,
    artifacts: new ArtifactStore(join(stateRoot, "artifacts")),
    config: loadConfig({}),
    grants: ["read" as const],
    mock: true,
    sandbox: {
      identity: "fixture",
      available: async () => true,
      run: async () => {
        throw new Error("No commands allowed");
      },
    },
    adapter: () => ({
      capabilities: () => ({
        streaming: true,
        tools: true,
        images: false,
        structuredOutput: false,
      }),
      estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0.001 }),
      async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
        requests.push({
          system: request.system,
          messages: structuredClone(request.messages),
        });
        yield { type: "text", delta: "Legacy recorded response" };
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
        };
        yield { type: "finish", reason: "stop" };
      },
    }),
  };
  return { frozen, journal, requests, options };
}

test("completed legacy sessions return recorded results without inference", async () => {
  const { frozen, journal, requests, options } = await fixture();
  try {
    for (const cp of frozen.checkpoints)
      journal.saveCheckpoint(frozen.sessionId, cp.key, cp.value);
    const expected = journal.checkpoint<any>(
      frozen.sessionId,
      "activeRun",
    ).result;
    const result = await new Controller(options).execute(
      frozen.sessionId,
      "ignored",
      { resume: true },
    );
    assert.deepEqual(result, expected);
    assert.equal(requests.length, 0);
  } finally {
    journal.close();
  }
});

test("unversioned unfinished checkpoints preserve task digests and exact model inputs", async () => {
  const { frozen, journal, requests, options } = await fixture();
  try {
    let frozenDigest: string | undefined;
    for (const cp of frozen.checkpoints) {
      delete cp.value.result;
      if (cp.key.startsWith("agent:")) {
        frozenDigest = cp.value.taskDigest;
        cp.value.startedAt = Date.now();
        cp.value.step = 0;
        cp.value.messages = [cp.value.messages[0]];
        cp.value.artifacts = [];
        cp.value.usage = { inputTokens: 0, outputTokens: 0, cost: 0 };
      } else {
        cp.value.handoffs = {};
        cp.value.artifacts = [];
        cp.value.usage = { inputTokens: 0, outputTokens: 0, cost: 0 };
      }
      journal.saveCheckpoint(frozen.sessionId, cp.key, cp.value);
    }
    const result = await new Controller(options).execute(
      frozen.sessionId,
      "ignored",
      { resume: true },
    );
    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(requests, [frozen.captured]);
    const key = frozen.checkpoints.find((cp: any) =>
      cp.key.startsWith("agent:"),
    ).key;
    assert.equal(
      journal.checkpoint<any>(frozen.sessionId, key).taskDigest,
      frozenDigest,
    );
  } finally {
    journal.close();
  }
});

test("new local runs record the delegation version and explicit legacy runs remain legacy", async () => {
  for (const executionVersion of [undefined, 1] as const) {
    const { frozen, journal, options } = await fixture();
    try {
      const controller = new Controller({ ...options, executionVersion });
      const result = await controller.execute(
        frozen.sessionId,
        "Explain the repository",
      );
      assert.equal(result.status, "completed", result.summary);
      assert.equal(
        journal.checkpoint<any>(frozen.sessionId, "activeRun").executionVersion,
        executionVersion ?? 2,
      );
    } finally {
      journal.close();
    }
  }
});

test("unversioned interrupted writers retain legacy prompts and do not repeat completed tool effects", async () => {
  const { delegationFixture } = await import("./helpers/delegation-fixture.js");
  let interrupted = false;
  let implementationCalls = 0;
  const prompts: string[] = [];
  const adapter = {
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
            summary: "Verified the sum.",
          }),
        };
      } else if (req.system.includes("You are @dev")) {
        prompts.push(req.messages[0]!.content);
        if (req.messages.at(-1)!.role !== "tool") {
          implementationCalls++;
          yield {
            type: "tool_call",
            call: {
              id: "legacy-fix",
              name: "write",
              arguments: {
                path: "sum.cjs",
                content: "module.exports = (a,b) => a+b;\n",
              },
            },
          };
        } else if (!interrupted) {
          interrupted = true;
          throw new Error("Interrupted legacy inference");
        } else
          yield {
            type: "text",
            delta: "Legacy unstructured implementation response.",
          };
      } else yield { type: "text", delta: "Developer tests are present." };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.001 },
      };
      yield { type: "finish", reason: "stop" };
    },
  };
  const { journal, session, controller } = await delegationFixture(adapter);
  try {
    controller.options.executionVersion = 1;
    const blocked = await controller.execute(session.id, "Fix sum");
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.summary, /Interrupted legacy inference/);
    const state = journal.checkpoint<any>(session.id, "activeRun");
    delete state.executionVersion;
    journal.saveCheckpoint(session.id, "activeRun", state);
    const taskKey = `agent:${state.id}:impl-implementation`;
    const previous = journal.checkpoint<any>(session.id, taskKey);
    controller.options.executionVersion = 2;
    const result = await controller.execute(session.id, "", { resume: true });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(implementationCalls, 1);
    assert.equal(new Set(prompts).size, 1);
    assert.equal(
      journal.checkpoint<any>(session.id, taskKey).taskDigest,
      previous.taskDigest,
    );
  } finally {
    journal.close();
  }
});
