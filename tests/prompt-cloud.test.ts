import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { submissionSchema } from "../packages/cloud/src/contracts.js";
import { runCloud } from "../packages/cloud/src/client.js";
import { loadConfig, readConfig } from "../packages/core/src/config.js";
import { resolvePrompts } from "../packages/core/src/prompts.js";
import { Journal } from "../packages/core/src/journal.js";
import { git } from "../packages/core/src/workspace.js";

const submission = {
  schemaVersion: 1,
  request: "Explain the project",
  repositoryKey: "fixture",
  mode: "read",
  snapshot: { schemaVersion: 1, base: "a".repeat(40), files: [] },
};

test("cloud submissions accept explicit prompts and reject malformed prompt settings", () => {
  assert.deepEqual(
    submissionSchema.parse({
      ...submission,
      prompts: { master: "Be concise", departments: { dev: "Check errors" } },
    }).prompts,
    { master: "Be concise", departments: { dev: "Check errors" } },
  );
  assert.equal(submissionSchema.parse(submission).prompts, undefined);
  assert.deepEqual(
    submissionSchema.parse({ ...submission, prompts: {} }).prompts,
    {},
  );
  for (const prompts of [
    null,
    [],
    "text",
    { master: 1 },
    { master: "a".repeat(32001) },
    { departments: { dev: false } },
    { departments: { Dev: "invalid name" } },
    { departments: { dev: "a".repeat(16001) } },
    { apiKey: "secret" },
  ]) {
    assert.equal(
      submissionSchema.safeParse({ ...submission, prompts }).success,
      false,
    );
  }
});

test("cloud client sends only effective prompt settings and explicitly sends empty settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "tfvn-prompt-cloud-"));
  const repository = join(root, "repo");
  const received: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.end(JSON.stringify({ id: "remote" }));
    } else if (req.url?.includes("/events"))
      res.end(JSON.stringify({ events: [] }));
    else
      res.end(
        JSON.stringify({ status: "completed", result: { artifacts: [] } }),
      );
  });
  const journal = new Journal(":memory:");
  const tokenEnv = "TFVN_PROMPT_CLOUD_TEST_TOKEN";
  const previousToken = process.env[tokenEnv];
  process.env[tokenEnv] = "cloud-token-secret";
  try {
    await git(root, ["init", "-q", repository]);
    await git(repository, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ]);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const custom of [true, false]) {
      const config = loadConfig({
        trusted: {
          cloud: { url, tokenEnv },
          providers: {
            qwen: {
              baseUrl: "https://example.test/v1",
              apiKeyEnv: "PRIVATE_PROVIDER_KEY",
            },
          },
          ...(custom
            ? {
                prompts: {
                  master: "Personal master",
                  departments: { dev: "Personal dev", qa: "Personal qa" },
                },
              }
            : {}),
        },
        project: custom
          ? {
              prompts: {
                master: "Project master",
                departments: { dev: "", qa: "Project qa" },
              },
            }
          : {},
      });
      await runCloud({
        repository,
        stateRoot: join(root, "state"),
        journal,
        session: journal.createSession(repository),
        config,
        request: "Explain the project",
        grants: ["read", "upload"],
        snapshot: { tracked: "working", untracked: [] },
        onEvent: () => {},
        resume: false,
      });
    }
    assert.deepEqual(
      received.map((payload: any) => payload.prompts),
      [{ master: "Project master", departments: { qa: "Project qa" } }, {}],
    );
    const body = JSON.stringify(received);
    for (const privateValue of [
      "cloud-token-secret",
      "PRIVATE_PROVIDER_KEY",
      "Personal master",
      "Personal dev",
      "Personal qa",
      "providers",
      "tokenEnv",
    ])
      assert.equal(body.includes(privateValue), false, privateValue);
  } finally {
    if (previousToken === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = previousToken;
    journal.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test("worker prompt overrides are applied before validating worker-only department targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "tfvn-worker-prompts-"));
  const trusted = join(root, "trusted.yaml");
  try {
    await mkdir(join(root, ".tfvn"));
    await writeFile(
      trusted,
      JSON.stringify({
        prompts: {
          master: "Worker master",
          departments: {
            personal_only: "Unavailable worker personal department",
          },
        },
      }),
    );
    await writeFile(
      join(root, ".tfvn", "config.yaml"),
      JSON.stringify({
        prompts: {
          master: "Snapshot master",
          departments: { snapshot_only: "Discard snapshot setting" },
        },
        departments: [
          {
            id: "editor",
            version: "1",
            model: {
              provider: "qwen",
              id: "qwen-plus",
              effort: "medium",
              contextTokens: 32000,
            },
            instructions: "Edit",
            capabilities: ["read"],
            tools: [],
            scope: "read",
            outputContract: "Text",
          },
        ],
      }),
    );
    assert.deepEqual(
      resolvePrompts(await readConfig(root, trusted, false, { prompts: {} })),
      {},
    );
    assert.deepEqual(
      resolvePrompts(
        await readConfig(root, trusted, false, {
          prompts: {
            master: "Client master",
            departments: { editor: "Client editor" },
          },
        }),
      ),
      { master: "Client master", departments: { editor: "Client editor" } },
    );
    await assert.rejects(
      readConfig(root, trusted, false, {
        prompts: { departments: { unknown_client_target: "Invalid" } },
      }),
      /Unknown department unknown_client_target/,
    );
    await assert.rejects(
      readConfig(root, trusted, false),
      /Unknown department personal_only/,
    );
    await assert.rejects(
      readConfig(root, trusted, false, { prompts: undefined }),
      /Unknown department personal_only/,
    );
    await writeFile(
      trusted,
      JSON.stringify({
        prompts: {
          master: "Worker master",
          departments: { dev: "Worker dev", qa: "Worker qa" },
        },
      }),
    );
    await writeFile(
      join(root, ".tfvn", "config.yaml"),
      JSON.stringify({
        prompts: {
          master: "Snapshot master",
          departments: { dev: "Snapshot dev" },
        },
      }),
    );
    assert.deepEqual(resolvePrompts(await readConfig(root, trusted, false)), {
      master: "Snapshot master",
      departments: { dev: "Snapshot dev", qa: "Worker qa" },
    });
    await writeFile(trusted, "{}");
    await writeFile(join(root, ".tfvn", "config.yaml"), "{}");
    const legacy = await readConfig(root, trusted, false);
    assert.equal(Object.hasOwn(legacy, "prompts"), false);
    assert.equal(Object.hasOwn(legacy.project, "prompts"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
