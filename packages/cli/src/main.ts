#!/usr/bin/env node
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readConfig, credentials } from "../../core/src/config.js";
import { Journal } from "../../core/src/journal.js";
import { delegationTaskProjection } from "../../core/src/delegation.js";
import { ArtifactStore } from "../../core/src/artifacts.js";
import { networkTools } from "../../core/src/network.js";
import { Controller } from "../../core/src/controller.js";
import { WorkflowLibrary } from "../../core/src/workflow-library.js";
import { executeSkillCommand } from "../../core/src/skill-commands.js";
import { executePromptCommand } from "../../core/src/prompt-commands.js";
import { DockerSandbox } from "../../core/src/sandbox.js";
import { adapterFor, MockAdapter } from "../../providers/src/index.js";
import {
  type Capability,
  capabilitySchema,
  VERSION,
} from "../../core/src/contracts.js";
import { runProcess } from "../../core/src/process.js";
import { publishDraft } from "../../core/src/publication.js";
import { outputEvent, oneEvent, terminalText } from "./output.js";
const help = `TFVN Harness ${VERSION} (internal development build)\n\nUsage:\n  tfvn                         Interactive terminal\n  tfvn run "request"           Execute a request\n  tfvn resume <session>        Resume persisted work\n  tfvn status <session>        Inspect progress\n  tfvn tasks <session>         Inspect current delegated tasks\n  tfvn workflow plan <name>    Plan or revise a reusable workflow\n  tfvn workflow save           Save a preview (--session <id>)\n  tfvn workflow list           List personal workflows\n  tfvn workflow show <name>    Inspect a saved workflow\n  tfvn workflow run <name> <request>  Run a saved workflow\n  tfvn skill add <source>      Import a local skill or HTTPS Git repository\n  tfvn skill list              List personal skills\n  tfvn skill show <name> [revision]  Inspect a skill\n  tfvn skill assign <department> <skills...>  Assign skills\n  tfvn skill unassign <department> <skills...>  Remove assignments\n  tfvn prompt show [target]     Inspect effective behavioral guidance\n  tfvn prompt set <target> <text>  Set master or department guidance\n  tfvn prompt reset <target>    Restore inherited guidance\n  tfvn departments             Department profiles\n  tfvn doctor [--live]          Check tools and provider setup\n\nOptions:\n  --json                       Versioned JSON events\n  --repo <path>                Repository (default: current directory)\n  --state <path>               Local journal/artifact directory\n  --config <path>              Trusted user settings\n  --project                    Edit repository prompt settings (prompt only)\n  --file <path>                Read prompt text from a file (prompt set only)\n  --library <path>             Personal workflow/department/skill library\n  --git                       Import source as a Git repository (skill add)\n  --path <subdirectory>        Skill directory within Git repository\n  --ref <branch-or-tag>        Git revision to import\n  --workflow <name>            Select a saved workflow for run\n  --session <id>               Continue a planning conversation\n  --allow edit,execute         Explicit capabilities for this run\n  --snapshot head|working      Tracked source policy (default: head)\n  --include <path>             Select an untracked file (repeatable)\n  --cloud                      Submit authorized snapshot to configured cloud\n  --pr                         Publish a verified branch and draft GitHub PR\n  --mock                       Offline read-only demonstration\n  --help / --version\n`;
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      repo: { type: "string" },
      state: { type: "string" },
      config: { type: "string" },
      library: { type: "string" },
      project: { type: "boolean" },
      file: { type: "string" },
      workflow: { type: "string" },
      git: { type: "boolean" },
      path: { type: "string" },
      ref: { type: "string" },
      session: { type: "string" },
      allow: { type: "string" },
      snapshot: { type: "string" },
      include: { type: "string", multiple: true },
      cloud: { type: "boolean" },
      pr: { type: "boolean" },
      mock: { type: "boolean" },
      live: { type: "boolean" },
      help: { type: "boolean" },
      version: { type: "boolean" },
    },
  });
  if (values.help || values.version) {
    process.stdout.write(
      values.json
        ? JSON.stringify(
            oneEvent("help", { text: values.version ? VERSION : help }),
          ) + "\n"
        : values.version
          ? VERSION + "\n"
          : help,
    );
    return;
  }
  if (values.cloud && values.pr)
    throw new Error(
      "Cloud results require local integration and verification before PR publication. Run --cloud, then apply and verify its returned patch locally.",
    );
  const command = positionals[0] ?? "interactive";
  if (
    values.cloud &&
    (command === "prompt" || /^\s*\/prompt\b/.test(positionals[1] ?? ""))
  )
    throw new Error("Prompt management is local; --cloud is unsupported");
  if (
    values.cloud &&
    (command === "skill" || /^\s*\/skill\b/.test(positionals[1] ?? ""))
  )
    throw new Error(
      "Skill library management is local; --cloud is unsupported",
    );
  if (
    values.cloud &&
    (values.workflow ||
      command === "workflow" ||
      /^\s*\/workflow\b/.test(positionals[1] ?? ""))
  )
    throw new Error(
      "Custom workflows and workflow planning are local; --cloud is not supported",
    );
  if (
    ![
      "interactive",
      "run",
      "resume",
      "status",
      "tasks",
      "departments",
      "doctor",
      "workflow",
      "skill",
      "prompt",
    ].includes(command)
  )
    throw new Error(`Unknown command ${command}`);
  if (
    command !== "prompt" &&
    (values.project !== undefined || values.file !== undefined)
  )
    throw new Error("--project and --file are used with tfvn prompt");
  if (command === "prompt") {
    const supported = new Set([
      "json",
      "repo",
      "state",
      "config",
      "library",
      "project",
      "file",
    ]);
    for (const name of Object.keys(values))
      if (!supported.has(name))
        throw new Error(`--${name} is unsupported for tfvn prompt`);
    const repository = resolve(values.repo ?? process.cwd());
    const config = await readConfig(repository, values.config, values.library);
    const result = await executePromptCommand(
      { repository, config, trustedPath: values.config },
      [
        ...(values.project ? ["--project"] : []),
        ...(values.file !== undefined ? ["--file", values.file] : []),
        "--",
        ...positionals.slice(1),
      ],
    );
    if (values.json)
      outputEvent(oneEvent(`prompt.${result.action}`, result.payload), true);
    else process.stdout.write(terminalText(result.text) + "\n");
    return;
  }
  const workflowAction = command === "workflow" ? positionals[1] : undefined;
  if (
    (values.git || values.path || values.ref) &&
    !(command === "skill" && positionals[1] === "add")
  )
    throw new Error("--git, --path and --ref are used with tfvn skill add");
  if (
    command === "workflow" &&
    !["plan", "save", "list", "show", "run"].includes(workflowAction ?? "")
  )
    throw new Error(
      "Use tfvn workflow plan <name> [instructions], save --session <id>, list, show <name>, or run <name> <request>",
    );
  if (
    command === "workflow" &&
    ["plan", "show", "run"].includes(workflowAction!) &&
    !positionals[2]
  )
    throw new Error("Workflow name is required");
  if (workflowAction === "run" && !positionals[3])
    throw new Error("Workflow run requires a request");
  if (workflowAction === "save" && !values.session)
    throw new Error("Workflow save requires --session <planning-session>");
  if (values.workflow && command !== "run")
    throw new Error("--workflow is used with tfvn run");
  if (
    (command === "run" && !positionals[1]) ||
    (["resume", "status", "tasks"].includes(command) && !positionals[1])
  )
    throw new Error(
      `${command} requires ${command === "run" ? "a request" : "a session ID"}`,
    );
  const stateRoot = resolve(
    values.state ??
      process.env.TFVN_STATE_DIR ??
      join(homedir(), ".local", "state", "tfvn"),
  );
  const journal = new Journal(join(stateRoot, "sessions.sqlite"));
  let repository = resolve(values.repo ?? process.cwd());
  try {
    if (command === "tasks") {
      const id = positionals[1]!;
      outputEvent(
        {
          ...oneEvent("tasks", delegationTaskProjection(journal, id)),
          sessionId: id,
        },
        values.json ?? false,
      );
      return;
    }
    if (command === "resume" || command === "status" || values.session)
      repository = journal.session(
        values.session ?? positionals[1]!,
      ).repository;
    const config = await readConfig(repository, values.config, values.library);
    const sandbox = new DockerSandbox(config.sandboxImage);
    const json = values.json ?? false;
    const single = (type: string, payload: unknown) => {
      const event = oneEvent(type, payload);
      if (json) outputEvent(event, true);
      else
        process.stdout.write(
          terminalText(JSON.stringify(payload, null, 2)) + "\n",
        );
    };
    if (command === "skill") {
      const base = Object.fromEntries(
        Object.entries(config.departments).filter(
          ([id]) => !config.personalDepartmentIds?.includes(id),
        ),
      );
      const result = await executeSkillCommand(
        new WorkflowLibrary(values.library),
        base,
        [
          ...positionals.slice(1),
          ...(values.git ? ["--git"] : []),
          ...(values.path ? ["--path", values.path] : []),
          ...(values.ref ? ["--ref", values.ref] : []),
        ],
        repository,
      );
      if (json) single(`skill.${result.action}`, result.payload);
      else process.stdout.write(terminalText(result.text) + "\n");
      return;
    }
    if (
      values.cloud &&
      Object.values(config.departments).some(
        (profile) => profile.skills?.length,
      )
    )
      throw new Error(
        "Assigned personal skills require local execution; --cloud is unsupported",
      );
    if (workflowAction === "list" || workflowAction === "show") {
      const library = new WorkflowLibrary(values.library);
      const base = Object.fromEntries(
        Object.entries(config.departments).filter(
          ([id]) => !config.personalDepartmentIds?.includes(id),
        ),
      );
      single(
        `workflow.${workflowAction}`,
        workflowAction === "list"
          ? { workflows: await library.list() }
          : await library.load(positionals[2]!, base),
      );
      return;
    }
    if (command === "departments") {
      single("departments", { departments: Object.values(config.departments) });
      return;
    }
    if (command === "doctor") {
      const checks: any[] = [];
      for (const tool of ["git", "docker", "gh"]) {
        try {
          const r = await runProcess([tool, "--version"], { timeoutMs: 5000 });
          checks.push({
            name: tool,
            ok: r.exitCode === 0,
            detail: r.stdout.trim(),
          });
        } catch {
          checks.push({ name: tool, ok: false });
        }
      }
      checks.push({
        name: "sandbox image",
        ok: await sandbox.available(),
        detail: config.sandboxImage,
      });
      for (const provider of ["qwen", "openai", "anthropic"] as const) {
        const role = Object.values(config.departments).find(
          (d) => d.model.provider === provider,
        )!;
        const ep = config.providers[provider]!;
        let ok = !!process.env[ep.apiKeyEnv],
          detail = ok
            ? "Credentials configured; model access and quota untested"
            : `Set ${ep.apiKeyEnv}`;
        if (values.live && ok)
          try {
            const adapter = adapterFor(provider, {
              ...ep,
              apiKey: credentials(config, provider),
            });
            let finished = false;
            for await (const event of adapter.stream({
              model: role.model,
              system: "Reply OK.",
              messages: [{ role: "user", content: "Reply OK." }],
              tools: [],
              maxOutputTokens: 1024,
              signal: AbortSignal.timeout(30000),
            }))
              if (event.type === "finish") finished = true;
            ok = finished;
            detail = finished
              ? "Live model request completed"
              : "Live request incomplete";
          } catch (e) {
            ok = false;
            detail = String(e);
          }
        checks.push({
          name: provider,
          model: role.model.id,
          ok,
          liveTested: !!values.live,
          detail,
          pricingConfigured:
            ep.inputPerMillion !== undefined &&
            ep.outputPerMillion !== undefined,
        });
      }
      if (config.cloud) {
        try {
          const response = await fetch(new URL("/healthz", config.cloud.url), {
            signal: AbortSignal.timeout(5000),
          });
          checks.push({ name: "cloud", ok: response.ok });
        } catch {
          checks.push({ name: "cloud", ok: false });
        }
      }
      single("doctor", { checks });
      if (checks.some((c) => !c.ok)) process.exitCode = 2;
      return;
    }
    if (command === "status") {
      const id = positionals[1]!;
      const remote = journal.checkpoint<{ id: string; url: string }>(
        id,
        "remote",
      );
      if (remote) {
        const { CloudClient } = await import("../../cloud/src/client.js");
        if (!config.cloud) throw new Error("Cloud settings missing");
        single("status", {
          session: journal.session(id),
          remote: await new CloudClient(
            config.cloud.url,
            process.env[config.cloud.tokenEnv] ?? "",
          ).status(remote.id),
        });
      } else
        single("status", {
          session: journal.session(id),
          spending: journal.spending(id),
          result: journal.checkpoint<any>(id, "activeRun")?.result,
          tasks: delegationTaskProjection(journal, id),
          planning: journal.checkpoint(id, "workflowDraft"),
          events: journal.events(id).slice(-30),
        });
      return;
    }
    const grants: Capability[] = [
      ...new Set([
        "read" as const,
        ...(values.allow ?? "")
          .split(",")
          .filter(Boolean)
          .map((v) => capabilitySchema.parse(v)),
        ...(values.pr ? ["publish" as const] : []),
        ...(values.cloud ? ["upload" as const] : []),
      ]),
    ];
    if (values.snapshot && !["head", "working"].includes(values.snapshot))
      throw new Error("Snapshot must be head or working");
    const session =
      command === "resume" || values.session
        ? journal.session(values.session ?? positionals[1]!)
        : journal.createSession(repository);
    if (
      (values.cloud || journal.checkpoint(session.id, "remote")) &&
      (values.workflow ||
        workflowAction ||
        /^\s*\/workflow\b/.test(positionals[1] ?? "") ||
        journal.checkpoint<{ executionVersion?: number }>(
          session.id,
          "activeRun",
        )?.executionVersion === 3 ||
        journal.checkpoint<{ active?: boolean }>(session.id, "workflowDraft")
          ?.active)
    )
      throw new Error(
        "Custom workflows and workflow planning are local; --cloud is not supported",
      );
    const onEvent = (event: Parameters<typeof outputEvent>[0]) =>
      outputEvent(event, json);
    const saved = journal.checkpoint<{ grants: Capability[]; mock: boolean }>(
      session.id,
      "options",
    );
    if (command === "resume" && saved && !values.allow)
      grants.push(...saved.grants.filter((c) => !grants.includes(c)));
    journal.saveCheckpoint(session.id, "options", {
      grants,
      mock: values.mock ?? saved?.mock ?? false,
    });
    const mock = values.mock ?? saved?.mock ?? false;
    if ((values.cloud || journal.checkpoint(session.id, "remote")) && !mock) {
      const { runCloud } = await import("../../cloud/src/client.js");
      await runCloud({
        repository,
        stateRoot,
        journal,
        session,
        config,
        request: positionals.slice(1).join(" "),
        grants,
        snapshot: {
          tracked: values.snapshot === "working" ? "working" : "head",
          untracked: values.include ?? [],
        },
        onEvent,
        resume: command === "resume",
      });
      return;
    }
    const controller = new Controller({
      repository,
      stateRoot,
      journal,
      artifacts: new ArtifactStore(join(stateRoot, "artifacts")),
      config,
      sandbox,
      adapter: (role) =>
        mock
          ? new MockAdapter()
          : adapterFor(role.model.provider, {
              ...config.providers[role.model.provider]!,
              apiKey: credentials(config, role.model.provider),
            }),
      grants,
      onEvent,
      mock,
      libraryPath: values.library,
      trustedConfigPath: values.config,
      extensions: networkTools(config.allowedOrigins),
    });
    if (command === "interactive") {
      if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw new Error(
          'Interactive mode requires a terminal. Use tfvn run "request" --json for automation.',
        );
      const { terminal } = await import("./ui.js");
      await terminal(controller, session.id);
      return;
    }
    const event = journal.append(session.id, "session.opened", {
      repository,
      sessionId: session.id,
      mock,
    });
    onEvent(event);
    const abort = new AbortController();
    const cancel = () => abort.abort(new Error("cancelled"));
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      const request =
        command === "resume"
          ? ""
          : command === "workflow"
            ? `/workflow ${positionals.slice(1).join(" ")}`
            : positionals.slice(1).join(" ");
      if (request && !/^\s*\/prompt\b/.test(request))
        journal.append(session.id, "message", { text: request });
      const result = await controller.execute(session.id, request, {
        signal: abort.signal,
        resume: command === "resume",
        workflow: values.workflow,
        snapshot: {
          tracked: values.snapshot === "working" ? "working" : "head",
          untracked: values.include ?? [],
        },
      });
      if (values.pr) {
        const url = await publishDraft(repository, result, journal);
        onEvent(journal.append(session.id, "publication.completed", { url }));
        if (!json) process.stdout.write(url + "\n");
      }
      if (result.status !== "completed")
        process.exitCode = result.status === "cancelled" ? 130 : 2;
    } finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    }
  } finally {
    journal.close();
  }
}
main().catch((error) => {
  process.stderr.write(
    `tfvn: ${terminalText(error instanceof Error ? error.message : String(error))}\n`,
  );
  process.exitCode = 1;
});
