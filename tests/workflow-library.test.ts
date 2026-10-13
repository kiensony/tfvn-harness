import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as library from "../packages/core/src/workflow-library.js";
import { departments } from "../packages/core/src/departments.js";

import { workflowDraft, auditor } from "./helpers/workflow-fixture.js";
test("library saves atomically, pins revisions, and never mutates earlier definitions", async () => {
  assert.equal(typeof library.WorkflowLibrary, "function");
  const root = await mkdtemp(join(tmpdir(), "tfvn-library-"));
  const lib = new library.WorkflowLibrary(root);
  const first = await lib.save(
    { workflow: workflowDraft(), departments: [auditor()], unresolved: [] },
    departments,
  );
  assert.equal(first.definition.revision, 1);
  assert.equal(
    first.definition.stages[1]!.participants[1]!.department.revision,
    1,
  );
  const revised = auditor();
  revised.instructions = "Updated evidence requirements";
  const second = await lib.save(
    { workflow: workflowDraft(), departments: [revised], unresolved: [] },
    departments,
  );
  assert.equal(second.definition.revision, 2);
  const reopened = await new library.WorkflowLibrary(root).load(
    "release",
    departments,
    1,
  );
  assert.equal(
    reopened.departments.security_auditor!.instructions,
    "Inspect and cite evidence",
  );
  assert.equal(
    (await lib.load("release", departments)).departments.security_auditor!
      .instructions,
    revised.instructions,
  );
  assert.equal((await lib.list()).length, 1);
  assert.equal(
    (await lib.registry(departments)).security_auditor!.version,
    "2",
  );
  assert.equal(
    JSON.parse(await readFile(join(root, "catalog.json"), "utf8"))
      .schemaVersion,
    1,
  );
});
test("library rejects unresolved drafts, collisions, unavailable tools and invalid repair routes before writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "tfvn-library-invalid-"));
  const lib = new library.WorkflowLibrary(root);
  await assert.rejects(
    lib.save(
      {
        workflow: workflowDraft(),
        departments: [auditor()],
        unresolved: ["Choose a model"],
      },
      departments,
    ),
    /unresolved/i,
  );
  await assert.rejects(
    lib.save(
      {
        workflow: workflowDraft(),
        departments: [{ ...auditor(), id: "dev" }],
        unresolved: [],
      },
      departments,
    ),
    /collision|shadow/i,
  );
  await assert.rejects(
    lib.save(
      {
        workflow: workflowDraft(),
        departments: [{ ...auditor(), tools: ["missing_tool"] }],
        unresolved: [],
      },
      departments,
    ),
    /tool/i,
  );
  const draft = workflowDraft();
  draft.stages[1]!.onFailure = {
    action: "repair",
    stage: "validate",
    retries: 2,
  };
  await assert.rejects(
    lib.save(
      { workflow: draft, departments: [auditor()], unresolved: [] },
      departments,
    ),
    /repair/i,
  );
  assert.deepEqual(await lib.list(), []);
});

test("an empty personal library preserves the legacy effective configuration", async () => {
  const { readConfig, loadConfig } =
    await import("../packages/core/src/config.js");
  const root = await mkdtemp(join(tmpdir(), "tfvn-empty-lib-"));
  const actual = await readConfig(
    root,
    join(root, "trusted.yaml"),
    join(root, "library"),
  );
  assert.deepEqual(actual, loadConfig({}));
});
