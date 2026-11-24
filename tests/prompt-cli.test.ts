import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  stat,
  symlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { parse, stringify } from "yaml";
import { Journal } from "../packages/core/src/journal.js";
import { loadConfig, readConfig } from "../packages/core/src/config.js";
import {
  executePromptCommand,
  parsePromptArguments,
} from "../packages/core/src/prompt-commands.js";
import { runProcess } from "../packages/core/src/process.js";

async function fixture() {
  const repository = await mkdtemp(join(tmpdir(), "tfvn-prompts-"));
  const trustedPath = join(repository, "user.yaml");
  await mkdir(join(repository, ".tfvn"));
  await writeFile(
    trustedPath,
    "# Personal defaults\nprompts:\n  master: Keep answers concise. # retained\n  departments:\n    dev: Add regression coverage.\n",
  );
  await writeFile(
    join(repository, ".tfvn/config.yaml"),
    "# Repository guidance\nprompts:\n  master: Explain tradeoffs.\nchecks: [] # Keep checks\n",
  );
  return {
    repository,
    trustedPath,
    config: await readConfig(repository, trustedPath, false),
  };
}

test("prompt commands show inheritance and base role without provider configuration", async () => {
  const options = await fixture();
  const shown = await executePromptCommand(options, ["show", "dev"]);
  const entry = (shown.payload.entries as any[])[0];
  assert.equal(entry.source, "user");
  assert.equal(entry.guidance, "Add regression coverage.");
  assert.match(entry.baseRole, /Inspect and reproduce/);
  assert.doesNotMatch(JSON.stringify(shown.payload), /apiKeyEnv|baseUrl/);
  assert.match(
    (await executePromptCommand(options, ["show", "master"])).text,
    /Explain tradeoffs/,
  );
});

test("explicit @master selects a custom department independently of shared master guidance", async () => {
  const options = await fixture();
  const { schemaVersion: _, ...profile } = options.config.departments.dev!;
  const projectPath = join(options.repository, ".tfvn", "config.yaml");
  const project = parse(await readFile(projectPath, "utf8"));
  project.departments = [
    { ...profile, id: "master", instructions: "Custom master department role" },
  ];
  await writeFile(projectPath, stringify(project));
  options.config = await readConfig(
    options.repository,
    options.trustedPath,
    false,
  );
  const changed = await executePromptCommand(options, [
    "set",
    "@master",
    "Department guidance",
  ]);
  options.config = changed.config!;
  assert.equal(
    parse(await readFile(options.trustedPath, "utf8")).prompts.master,
    "Keep answers concise.",
  );
  assert.equal(
    options.config.prompts?.departments?.master,
    "Department guidance",
  );
  const shown = await executePromptCommand(options, ["show"]);
  const entries = shown.payload.entries as any[];
  assert.equal(
    entries.find((value) => value.target === "master").guidance,
    "Explain tradeoffs.",
  );
  assert.equal(
    entries.find((value) => value.target === "@master").guidance,
    "Department guidance",
  );
  assert.match(shown.text, /^Master ·/);
  assert.match(shown.text, /\n@master ·/);
  const direct = await executePromptCommand(options, ["show", "@master"]);
  assert.equal(
    (direct.payload.entries as any[])[0].baseRole,
    "Custom master department role",
  );
  const reset = await executePromptCommand(options, ["reset", "@master"]);
  assert.equal(reset.config?.prompts?.departments?.master, undefined);
  assert.equal(reset.config?.prompts?.master, "Keep answers concise.");
});

test("prompt edits preserve YAML comments and unrelated fields and update only the selected memory layer", async () => {
  const options = await fixture();
  const departments = options.config.departments;
  const changed = await executePromptCommand(options, [
    "set",
    "@dev",
    "Use small patches.",
    "--project",
  ]);
  const yaml = await readFile(
    join(options.repository, ".tfvn/config.yaml"),
    "utf8",
  );
  assert.match(yaml, /# Repository guidance/);
  assert.match(yaml, /# Keep checks/);
  assert.equal(parse(yaml).prompts.departments.dev, "Use small patches.");
  assert.equal(changed.config?.departments, departments);
  assert.equal(
    changed.config?.prompts?.departments?.dev,
    "Add regression coverage.",
  );
  assert.equal(
    changed.config?.project.prompts?.departments?.dev,
    "Use small patches.",
  );
  assert.equal(
    (await stat(join(options.repository, ".tfvn/config.yaml"))).mode & 0o077,
    0,
  );
});

test("empty project prompt disables inheritance and reset restores it", async () => {
  let options = await fixture();
  const disabled = await executePromptCommand(options, [
    "set",
    "dev",
    "",
    "--project",
  ]);
  options = { ...options, config: disabled.config! };
  const shown = await executePromptCommand(options, ["show", "dev"]);
  assert.equal((shown.payload.entries as any[])[0].guidance, "");
  assert.equal((shown.payload.entries as any[])[0].source, "project");
  const reset = await executePromptCommand(options, [
    "reset",
    "dev",
    "--project",
  ]);
  const inherited = await executePromptCommand(
    { ...options, config: reset.config! },
    ["show", "dev"],
  );
  assert.equal(
    (inherited.payload.entries as any[])[0].guidance,
    "Add regression coverage.",
  );
  assert.equal(
    parse(await readFile(join(options.repository, ".tfvn/config.yaml"), "utf8"))
      .prompts.departments,
    undefined,
  );
});

test("prompt set accepts a repository-relative file and rejects unknown targets and malformed usage before writes", async () => {
  const options = await fixture();
  await writeFile(
    join(options.repository, "guidance.txt"),
    "First line\nSecond line\n",
  );
  await executePromptCommand(options, [
    "set",
    "master",
    "--file",
    "guidance.txt",
  ]);
  assert.equal(
    parse(await readFile(options.trustedPath, "utf8")).prompts.master,
    "First line\nSecond line\n",
  );
  const before = await readFile(options.trustedPath, "utf8");
  for (const args of [
    ["set", "missing", "text"],
    ["show", "master", "extra"],
    ["reset", "master", "--file", "guidance.txt"],
    ["set", "master", "text", "--file", "guidance.txt"],
    ["set", "master", "one", "two"],
    ["set", "master", "text", "--unknown"],
  ]) {
    await assert.rejects(executePromptCommand(options, args));
  }
  assert.equal(await readFile(options.trustedPath, "utf8"), before);
  assert.deepEqual(parsePromptArguments('set @dev "" --project'), [
    "set",
    "@dev",
    "",
    "--project",
  ]);
  assert.throws(() => parsePromptArguments('set master "unfinished'), /quote/);
});

test("prompt set creates missing settings safely and honors TFVN_CONFIG", async () => {
  const repository = await mkdtemp(join(tmpdir(), "tfvn-prompts-new-"));
  const trustedPath = join(repository, "personal", "config.yaml");
  const previous = process.env.TFVN_CONFIG;
  process.env.TFVN_CONFIG = trustedPath;
  try {
    const options = { repository, config: loadConfig({}) };
    await executePromptCommand(options, ["set", "master", "Personal guidance"]);
    assert.equal(
      parse(await readFile(trustedPath, "utf8")).prompts.master,
      "Personal guidance",
    );
    assert.equal((await stat(trustedPath)).mode & 0o077, 0);
    await executePromptCommand(options, [
      "set",
      "dev",
      "Repository guidance",
      "--project",
    ]);
    assert.equal(
      parse(await readFile(join(repository, ".tfvn", "config.yaml"), "utf8"))
        .prompts.departments.dev,
      "Repository guidance",
    );
  } finally {
    if (previous === undefined) delete process.env.TFVN_CONFIG;
    else process.env.TFVN_CONFIG = previous;
  }
});

test("invalid YAML or oversized guidance leaves the original file intact", async () => {
  const options = await fixture();
  const before = await readFile(options.trustedPath, "utf8");
  await assert.rejects(
    executePromptCommand(options, ["set", "dev", "x".repeat(16001)]),
  );
  assert.equal(await readFile(options.trustedPath, "utf8"), before);
  const invalid = "prompts: [unfinished\n";
  await writeFile(options.trustedPath, invalid);
  await assert.rejects(
    executePromptCommand(options, ["set", "master", "new guidance"]),
    /Invalid YAML/,
  );
  assert.equal(await readFile(options.trustedPath, "utf8"), invalid);
});

const cli = resolve("packages/cli/src/main.ts");
async function invoke(
  options: Awaited<ReturnType<typeof fixture>>,
  args: string[],
) {
  return runProcess(
    [
      process.execPath,
      "--import",
      "tsx",
      cli,
      ...args,
      "--repo",
      options.repository,
      "--config",
      options.trustedPath,
      "--library",
      join(options.repository, "library"),
      "--state",
      join(options.repository, "state"),
      "--json",
    ],
    { timeoutMs: 30000 },
  );
}

test("CLI prompt commands work without credentials and emit versioned local events", async () => {
  const options = await fixture();
  const shown = await invoke(options, ["prompt", "show", "master"]);
  assert.equal(shown.exitCode, 0, shown.stderr);
  const event = JSON.parse(shown.stdout);
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, "prompt.show");
  assert.equal(event.payload.entries[0].guidance, "Explain tradeoffs.");
  const set = await invoke(options, [
    "prompt",
    "set",
    "master",
    "",
    "--project",
  ]);
  assert.equal(set.exitCode, 0, set.stderr);
  assert.equal(
    parse(await readFile(join(options.repository, ".tfvn/config.yaml"), "utf8"))
      .prompts.master,
    "",
  );
  const reset = await invoke(options, [
    "prompt",
    "reset",
    "master",
    "--project",
  ]);
  assert.equal(reset.exitCode, 0, reset.stderr);
  assert.equal(
    parse(await readFile(join(options.repository, ".tfvn/config.yaml"), "utf8"))
      .prompts,
    undefined,
  );
});

test("CLI rejects cloud prompt management and flags outside their scope", async () => {
  const options = await fixture();
  for (const args of [
    ["prompt", "show", "--cloud"],
    ["run", "/prompt show", "--cloud"],
    ["departments", "--project"],
    ["prompt", "show", "--allow", "execute"],
    ["prompt", "show", "--file", "x"],
  ]) {
    const result = await invoke(options, args);
    assert.notEqual(result.exitCode, 0, result.stdout + result.stderr);
  }
});

test("CLI slash prompt management does not enter task message history", async () => {
  const options = await fixture();
  const result = await invoke(options, [
    "run",
    '/prompt set @dev "Temporary management instruction"',
  ]);
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  const events = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const session = events.find(
    (event) => event.type === "session.opened",
  ).sessionId;
  const journal = new Journal(
    join(options.repository, "state", "sessions.sqlite"),
  );
  try {
    assert.equal(
      journal.events(session).filter((event) => event.type === "message")
        .length,
      0,
    );
    assert.ok(events.some((event) => event.type === "prompt.completed"));
  } finally {
    journal.close();
  }
});

test("prompt edits resolve YAML aliases and reject deleting a referenced anchor before writing", async () => {
  const options = await fixture();
  const original =
    "# Aliased guidance\nprompts:\n  master: &guide Be concise.\n  departments:\n    dev: *guide\n";
  await writeFile(options.trustedPath, original);
  options.config = await readConfig(
    options.repository,
    options.trustedPath,
    false,
  );
  await assert.rejects(
    executePromptCommand(options, ["reset", "master"]),
    /alias|anchor/i,
  );
  assert.equal(await readFile(options.trustedPath, "utf8"), original);
  const changed = await executePromptCommand(options, [
    "set",
    "dev",
    "Use precise names.",
  ]);
  const saved = parse(await readFile(options.trustedPath, "utf8"));
  assert.equal(saved.prompts.master, "Be concise.");
  assert.equal(saved.prompts.departments.dev, "Use precise names.");
  assert.match(
    await readFile(options.trustedPath, "utf8"),
    /# Aliased guidance/,
  );
  const reset = await executePromptCommand(
    { ...options, config: changed.config! },
    ["reset", "master"],
  );
  assert.equal(reset.config?.prompts?.master, undefined);
  assert.equal(reset.config?.prompts?.departments?.dev, "Use precise names.");
});

test("project prompt mutations reject symlinked settings directories and files", async () => {
  const personal = await mkdtemp(join(tmpdir(), "tfvn-personal-prompts-"));
  const trustedPath = join(personal, "config.yaml");
  const original = "prompts:\n  master: Personal guidance\n";
  await writeFile(trustedPath, original);
  for (const linked of ["directory", "file"]) {
    const repository = await mkdtemp(join(tmpdir(), "tfvn-project-prompts-"));
    if (linked === "directory")
      await symlink(personal, join(repository, ".tfvn"), "dir");
    else {
      await mkdir(join(repository, ".tfvn"));
      await symlink(
        trustedPath,
        join(repository, ".tfvn", "config.yaml"),
        "file",
      );
    }
    const options = { repository, trustedPath, config: loadConfig({}) };
    for (const action of ["set", "reset"]) {
      await assert.rejects(
        executePromptCommand(options, [
          action,
          "master",
          ...(action === "set" ? ["Project guidance"] : []),
          "--project",
        ]),
        /directory|regular file|symlink/i,
      );
      assert.equal(await readFile(trustedPath, "utf8"), original);
    }
  }
});

test("project prompt mutations allow a symlinked repository root and reject a non-directory settings parent", async () => {
  const root = await mkdtemp(join(tmpdir(), "tfvn-project-prompt-root-"));
  const repository = join(root, "actual");
  await mkdir(repository);
  const alias = join(root, "alias");
  await symlink(repository, alias, "dir");
  await executePromptCommand({ repository: alias, config: loadConfig({}) }, [
    "set",
    "master",
    "Repository guidance",
    "--project",
  ]);
  assert.equal(
    parse(await readFile(join(repository, ".tfvn", "config.yaml"), "utf8"))
      .prompts.master,
    "Repository guidance",
  );
  const invalidRepository = join(root, "invalid");
  await mkdir(invalidRepository);
  await writeFile(join(invalidRepository, ".tfvn"), "not a directory");
  await assert.rejects(
    executePromptCommand(
      { repository: invalidRepository, config: loadConfig({}) },
      ["set", "master", "Project guidance", "--project"],
    ),
    /directory/i,
  );
  assert.equal(
    await readFile(join(invalidRepository, ".tfvn"), "utf8"),
    "not a directory",
  );
});
