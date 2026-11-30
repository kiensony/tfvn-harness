import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorkflowLibrary } from "../packages/core/src/workflow-library.js";
import { departments } from "../packages/core/src/departments.js";
import { workflowDraft, auditor } from "./helpers/workflow-fixture.js";
import { runProcess } from "../packages/core/src/process.js";
const cli = resolve("packages/cli/src/main.ts");
test("CLI inspects personal workflows and departments through --library and rejects cloud workflows", async () => {
  const root = await mkdtemp(join(tmpdir(), "tfvn-workflow-cli-"));
  const lib = new WorkflowLibrary(join(root, "library"));
  await lib.save(
    { workflow: workflowDraft(), departments: [auditor()], unresolved: [] },
    departments,
  );
  const invoke = (...args: string[]) =>
    runProcess(
      [
        process.execPath,
        "--import",
        "tsx",
        cli,
        ...args,
        "--library",
        lib.root,
        "--state",
        join(root, "state"),
        "--json",
      ],
      { timeoutMs: 30000 },
    );
  const list = await invoke("workflow", "list");
  assert.equal(list.exitCode, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).payload.workflows[0].name, "release");
  const show = await invoke("workflow", "show", "release");
  assert.equal(show.exitCode, 0, show.stderr);
  assert.equal(
    JSON.parse(show.stdout).payload.definition.stages[1].participants[1]
      .department.revision,
    1,
  );
  const profiles = await invoke("departments");
  assert.equal(profiles.exitCode, 0, profiles.stderr);
  assert.ok(
    JSON.parse(profiles.stdout).payload.departments.some(
      (d: any) => d.id === "security_auditor",
    ),
  );
  const cloud = await invoke(
    "run",
    "Fix sum",
    "--workflow",
    "release",
    "--cloud",
  );
  assert.notEqual(cloud.exitCode, 0);
  assert.match(cloud.stderr, /workflow.*local|cloud.*workflow/i);
  const slashCloud = await invoke(
    "run",
    "/workflow run release Fix sum",
    "--cloud",
  );
  assert.notEqual(slashCloud.exitCode, 0);
  assert.match(slashCloud.stderr, /workflow.*local|cloud.*workflow/i);
});

test("CLI cannot resume a persisted custom workflow in cloud", async () => {
  const { Journal } = await import("../packages/core/src/journal.js");
  const root = await mkdtemp(join(tmpdir(), "tfvn-custom-cloud-"));
  const journal = new Journal(join(root, "sessions.sqlite"));
  const session = journal.createSession(resolve("."));
  journal.saveCheckpoint(session.id, "activeRun", { executionVersion: 3 });
  journal.close();
  const result = await runProcess(
    [
      process.execPath,
      "--import",
      "tsx",
      cli,
      "resume",
      session.id,
      "--state",
      root,
      "--cloud",
      "--library",
      join(root, "library"),
    ],
    { timeoutMs: 30000 },
  );
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /workflow.*local|cloud.*workflow/i);
});
