import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorkflowLibrary } from "../packages/core/src/workflow-library.js";
import { departments } from "../packages/core/src/departments.js";
import { readConfig } from "../packages/core/src/config.js";
import { runProcess } from "../packages/core/src/process.js";
import { workflowDraft, auditor } from "./helpers/workflow-fixture.js";
import { delegationFixture } from "./helpers/delegation-fixture.js";
import type {
  ModelAdapter,
  ModelEvent,
  ModelRequest,
} from "../packages/core/src/model.js";

const document = (body = "Inspect keyboard navigation.") =>
  `---\nname: accessibility\ndescription: Review accessible interfaces\n---\n${body}\n`;
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tfvn-skills-"));
  const source = join(root, "source");
  await mkdir(join(source, "references"), { recursive: true });
  await writeFile(join(source, "SKILL.md"), document());
  await writeFile(
    join(source, "references", "checklist.md"),
    "Check focus order.",
  );
  return { root, source, library: new WorkflowLibrary(join(root, "library")) };
}

test("a fresh library offers starter skills offline and resolves only each department's selections", async () => {
  const { root, library } = await fixture();
  const listed = await library.listSkills();
  assert.ok(listed.some((skill) => skill.name === "debugging"));
  const starter = await library.loadSkill("debugging", 1);
  assert.equal(starter.source.kind, "builtin");
  assert.ok(starter.files["SKILL.md"]?.includes(starter.instructions));
  await assert.rejects(readFile(join(library.root, "catalog.json")), {
    code: "ENOENT",
  });
  assert.equal((await library.registry(departments)).dev!.skills, undefined);
  await mkdir(join(root, ".tfvn"));
  await writeFile(
    join(root, ".tfvn/config.yaml"),
    "departmentSkills:\n  dev: [debugging]\n  qa: [regression-testing]\n",
  );
  const config = await readConfig(
    root,
    join(root, "no-config.yaml"),
    library.root,
  );
  assert.deepEqual(
    (await library.resolveSkills(config.departments.dev!)).map((s) => s.name),
    ["debugging"],
  );
  assert.deepEqual(
    (await library.resolveSkills(config.departments.qa!)).map((s) => s.name),
    ["regression-testing"],
  );
  assert.deepEqual(await library.resolveSkills(config.departments.review!), []);
});

test("same-name imports keep pinned starter skills and pre-existing personal revisions intact", async () => {
  const { root, source, library } = await fixture();
  await writeFile(
    join(source, "SKILL.md"),
    document("Personal debugging guidance").replace(
      "name: accessibility",
      "name: debugging",
    ),
  );
  await library.assignSkills("dev", ["debugging"], departments);
  assert.equal((await library.addSkill(source)).revision, 2);
  const dev = (await library.registry(departments)).dev!;
  assert.equal((await library.resolveSkills(dev))[0]!.source.kind, "builtin");
  assert.equal(
    (await library.loadSkill("debugging")).instructions,
    "Personal debugging guidance",
  );
  const legacy = new WorkflowLibrary(join(root, "legacy"));
  const local = { ...(await library.loadSkill("debugging", 2)), revision: 1 };
  await mkdir(legacy.root);
  await writeFile(
    join(legacy.root, "catalog.json"),
    JSON.stringify({
      schemaVersion: 1,
      workflows: {},
      departments: {},
      skills: { debugging: [local] },
    }),
  );
  assert.deepEqual(await legacy.loadSkill("debugging", 1), local);
  assert.equal((await legacy.addSkill(source)).revision, 2);
});

test("imported skill revisions and department assignments survive source and library edits", async () => {
  const { source, library } = await fixture();
  const first = await library.addSkill(source);
  assert.equal(first.revision, 1);
  assert.equal(first.files["references/checklist.md"], "Check focus order.");
  await library.assignSkills("dev", ["accessibility"], departments);
  await writeFile(join(source, "SKILL.md"), document("Updated guidance."));
  assert.equal((await library.addSkill(source)).revision, 2);
  let registry = await library.registry(departments);
  assert.match(
    (await library.resolveSkills(registry.dev!))[0]!.instructions,
    /keyboard/,
  );
  await library.assignSkills("dev", ["accessibility"], departments);
  registry = await library.registry(departments);
  assert.match(
    (await library.resolveSkills(registry.dev!))[0]!.instructions,
    /Updated/,
  );
  assert.equal(registry.qa!.skills, undefined);
  assert.deepEqual(
    (await library.listSkills())
      .filter((s) => s.source.kind === "local")
      .map((s) => s.name),
    ["accessibility"],
  );
  await library.assignSkills("dev", ["accessibility"], departments, true);
  assert.deepEqual(
    await library.resolveSkills((await library.registry(departments)).dev!),
    [],
  );
});

test("workflow revisions pin the skills on personal departments", async () => {
  const { source, library } = await fixture();
  await library.addSkill(source);
  const first = await library.save(
    {
      workflow: workflowDraft(),
      departments: [{ ...auditor(), skills: ["accessibility"] }],
      unresolved: [],
    },
    departments,
  );
  await writeFile(join(source, "SKILL.md"), document("New audit rules."));
  await library.addSkill(source);
  await library.assignSkills(
    "security_auditor",
    ["accessibility"],
    departments,
  );
  const old = await library.load(
    "release",
    departments,
    first.definition.revision,
  );
  assert.match(
    (await library.resolveSkills(old.departments.security_auditor!))[0]!
      .instructions,
    /keyboard/,
  );
  const latest = (await library.registry(departments)).security_auditor!;
  assert.equal(latest.version, "2");
  assert.match(
    (await library.resolveSkills(latest))[0]!.instructions,
    /New audit/,
  );
});

test("skill names matching object properties are imported and assigned normally", async () => {
  const { source, library } = await fixture();
  await writeFile(
    join(source, "SKILL.md"),
    document().replace("name: accessibility", "name: constructor"),
  );
  const skill = await library.addSkill(source);
  assert.equal(skill.name, "constructor");
  await library.assignSkills("dev", ["constructor"], departments);
  assert.equal(
    (
      await library.resolveSkills((await library.registry(departments)).dev!)
    )[0]!.name,
    "constructor",
  );
});

test("project skill assignments resolve for built-in and custom departments", async () => {
  const { root, source, library } = await fixture();
  await library.addSkill(source);
  await mkdir(join(root, ".tfvn"));
  await writeFile(
    join(root, ".tfvn/config.yaml"),
    JSON.stringify({
      departmentSkills: { dev: ["accessibility"] },
      departments: [
        { ...auditor(), schemaVersion: undefined, skills: ["accessibility"] },
      ],
    }),
  );
  const config = await readConfig(
    root,
    join(root, "no-config.yaml"),
    library.root,
  );
  for (const id of ["dev", "security_auditor"])
    assert.equal(
      (await library.resolveSkills(config.departments[id]!))[0]!.name,
      "accessibility",
    );
});

test("invalid imports and missing skill assignments leave the catalog unchanged", async () => {
  const { root, source, library } = await fixture();
  await library.addSkill(source);
  const before = await readFile(join(library.root, "catalog.json"), "utf8");
  await assert.rejects(
    library.assignSkills("missing", ["accessibility"], departments),
    /department/i,
  );
  await assert.rejects(
    library.assignSkills("dev", ["missing"], departments),
    /skill/i,
  );
  await writeFile(join(source, "SKILL.md"), "No frontmatter");
  await assert.rejects(library.addSkill(source), /frontmatter/i);
  await writeFile(join(source, "SKILL.md"), document());
  await symlink(join(root, "outside"), join(source, "escape"));
  await assert.rejects(library.addSkill(source), /symlink/i);
  assert.equal(
    await readFile(join(library.root, "catalog.json"), "utf8"),
    before,
  );
  await assert.rejects(
    library.addSkill("ext::touch /tmp/invalid", { git: true }),
    /https|source/i,
  );
  await assert.rejects(
    library.addSkill(source, { git: true, path: "../escape" }),
    /path/i,
  );
  await assert.rejects(
    library.addSkill("https://user:secret@example.com/repo.git"),
    /credentials/i,
  );
});

test("oversized and binary skill bundles are rejected before publishing", async () => {
  const { source, library } = await fixture();
  const before = await library.listSkills();
  await writeFile(join(source, "payload.bin"), Buffer.from([0, 1, 2]));
  await assert.rejects(library.addSkill(source), /UTF-8/);
  await writeFile(join(source, "payload.bin"), "a".repeat(1_000_001));
  await assert.rejects(library.addSkill(source), /size limit/);
  assert.deepEqual(await library.listSkills(), before);
});

test("Git skill imports use the selected revision and subdirectory without running repository code", async () => {
  const { root, source, library } = await fixture();
  async function git(...args: string[]) {
    const result = await runProcess(["git", ...args], { cwd: root });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  }
  await git("init", "-q");
  await writeFile(
    join(source, "SKILL.md"),
    document(
      "Inspect keyboard navigation. Preserve this literal character: \ufffd",
    ),
  );
  await git("add", "source");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "Initial skill",
  );
  await git("tag", "v1");
  const revision = await git("rev-parse", "HEAD");
  await writeFile(join(source, "SKILL.md"), document("Not yet committed."));
  const skill = await library.addSkill(root, {
    git: true,
    path: "source",
    ref: "v1",
  });
  assert.match(skill.instructions, /keyboard/);
  assert.match(skill.instructions, /Preserve this literal character: \ufffd/);
  assert.equal(skill.source.commit, revision);
  assert.equal(skill.source.path, "source");
  await writeFile(
    join(source, "references", "invalid.txt"),
    Buffer.from([0xc3, 0x28]),
  );
  await git("add", "source");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "Invalid UTF-8 fixture",
  );
  await assert.rejects(
    library.addSkill(root, { git: true, path: "source" }),
    /encoded data|UTF-8/i,
  );
});

test("CLI adds, inspects, assigns and unassigns skills without model credentials", async () => {
  const { root, source, library } = await fixture();
  const invoke = (...args: string[]) =>
    runProcess(
      [
        process.execPath,
        "--import",
        "tsx",
        resolve("packages/cli/src/main.ts"),
        ...args,
        "--json",
        "--repo",
        root,
        "--state",
        join(root, "state"),
        "--library",
        library.root,
      ],
      { timeoutMs: 30000 },
    );
  const added = await invoke("skill", "add", source);
  assert.equal(added.exitCode, 0, added.stderr);
  assert.equal(JSON.parse(added.stdout).payload.skill.name, "accessibility");
  assert.equal(
    (await invoke("skill", "assign", "@dev", "accessibility")).exitCode,
    0,
  );
  const profiles = await invoke("departments");
  assert.deepEqual(
    JSON.parse(profiles.stdout).payload.departments.find(
      (d: any) => d.id === "dev",
    ).skills,
    [{ name: "accessibility", revision: 1 }],
  );
  const list = await invoke("skill", "list");
  assert.ok(
    JSON.parse(list.stdout).payload.skills.some(
      (s: { name: string }) => s.name === "accessibility",
    ),
  );
  const show = await invoke("skill", "show", "accessibility");
  assert.match(JSON.parse(show.stdout).payload.skill.instructions, /keyboard/);
  assert.equal(
    (await invoke("skill", "unassign", "dev", "accessibility")).exitCode,
    0,
  );
  assert.notEqual(
    (await invoke("skill", "assign", "dev", "missing")).exitCode,
    0,
  );
  const cloud = await invoke("run", "/skill list", "--cloud");
  assert.notEqual(cloud.exitCode, 0);
  assert.match(cloud.stderr, /skill.*local/i);
});

for (const variant of ["assigned", "empty", "personal"] as const)
  test(`skill commands do not dispatch departments and interrupted ${variant} runs retain frozen skills`, async () => {
    const { source, library } = await fixture();
    const department = variant === "personal" ? "security_auditor" : "research";
    let interrupted = false;
    const seen: string[] = [];
    const adapter: ModelAdapter = {
      capabilities: () => ({
        streaming: true,
        tools: true,
        images: false,
        structuredOutput: false,
      }),
      estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0 }),
      async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
        if (req.system.includes("ROUTING CONTRACT")) {
          assert.ok(!req.system.includes("Inspect keyboard navigation"));
          yield {
            type: "text",
            delta: JSON.stringify({
              schemaVersion: 1,
              owner: department,
              collaborators: [],
              workflow: "readonly",
              outcome: "Inspect",
              scope: "read",
              risks: [],
              placement: "local",
              clarifications: [],
              artifacts: [],
            }),
          };
        } else {
          seen.push(req.system);
          if (!interrupted) {
            interrupted = true;
            throw new Error("Interrupted for test");
          }
          yield { type: "text", delta: "Inspection complete" };
        }
        yield {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 1, cost: 0 },
        };
        yield { type: "finish", reason: "stop" };
      },
    };
    const f = await delegationFixture(adapter);
    f.controller.options.libraryPath = library.root;
    if (variant === "personal") {
      await library.save(
        { workflow: workflowDraft(), departments: [auditor()], unresolved: [] },
        departments,
      );
      f.controller.options.config.departments =
        await library.registry(departments);
      f.controller.options.config.personalDepartmentIds = [department];
    }
    const added = await f.controller.execute(
      f.session.id,
      `/skill add "${source}"`,
    );
    assert.equal(added.status, "completed", added.summary);
    if (variant !== "empty")
      assert.equal(
        (
          await f.controller.execute(
            f.session.id,
            `/skill assign @${department} accessibility`,
          )
        ).status,
        "completed",
      );
    assert.equal(seen.length, 0);
    const result = await f.controller.execute(
      f.session.id,
      `@${department} inspect the project`,
    );
    assert.equal(result.status, "blocked", result.summary);
    await writeFile(
      join(source, "SKILL.md"),
      document("New skill guidance for future tasks."),
    );
    await library.addSkill(source);
    await f.controller.execute(
      f.session.id,
      `/skill assign ${department} accessibility`,
    );
    const resumed = await f.controller.execute(f.session.id, "", {
      resume: true,
    });
    assert.equal(resumed.status, "completed", resumed.summary);
    assert.equal(seen.length, 2);
    assert.ok(
      seen.every(
        (text) =>
          text.includes("Inspect keyboard navigation") ===
            (variant !== "empty") && !text.includes("New skill guidance"),
      ),
    );
    const next = await f.controller.execute(
      f.session.id,
      `@${department} inspect another task`,
    );
    assert.equal(next.status, "completed", next.summary);
    assert.match(seen.at(-1)!, /New skill guidance/);
    f.journal.close();
  });

test("workflow authoring resumes with the planner's frozen skills after reassignment", async () => {
  const { source, library } = await fixture();
  let calls = 0;
  const f = await delegationFixture({
    capabilities: () => ({
      streaming: true,
      tools: true,
      images: false,
      structuredOutput: false,
    }),
    estimateUsage: () => ({ inputTokens: 1, outputTokens: 1, cost: 0 }),
    async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
      assert.match(req.system, /Inspect keyboard navigation/);
      calls++;
      if (calls === 1) throw new Error("Interrupted planner");
      yield {
        type: "text",
        delta: JSON.stringify({
          message: "Review",
          workflow: workflowDraft(),
          departments: [{ ...auditor(), skills: ["accessibility"] }],
          unresolved: [],
        }),
      };
      yield {
        type: "usage",
        usage: { inputTokens: 1, outputTokens: 1, cost: 0 },
      };
      yield { type: "finish", reason: "stop" };
    },
  });
  f.controller.options.libraryPath = library.root;
  await f.controller.execute(f.session.id, `/skill add "${source}"`);
  await f.controller.execute(
    f.session.id,
    "/skill assign planner accessibility",
  );
  const first = await f.controller.execute(
    f.session.id,
    "/workflow plan release",
  );
  assert.equal(first.status, "blocked");
  await writeFile(join(source, "SKILL.md"), document("New planner guidance."));
  await library.addSkill(source);
  await f.controller.execute(
    f.session.id,
    "/skill assign planner accessibility",
  );
  const resumed = await f.controller.execute(f.session.id, "", {
    resume: true,
  });
  assert.equal(resumed.status, "completed", resumed.summary);
  assert.equal(calls, 2);
  const saved = await f.controller.execute(f.session.id, "/workflow save");
  assert.equal(saved.status, "completed", saved.summary);
  assert.equal(
    (await library.load("release", departments)).departments.security_auditor!
      .skills?.length,
    1,
  );
  f.journal.close();
});
