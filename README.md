# TFVN Harness

A terminal coding harness with department routing, isolated Git workspaces and revision-bound evidence. Every unmentioned message starts at `@assistant`. Qwen handles coordination and development, GPT handles planning and architecture, and Claude provides independent QA and review.

**Status: internal development build (`0.1.0-dev.1`).** The repository includes a working local orchestration path, provider adapters, a CLI/Ink interface, a cloud control plane and deployment templates. It is not a production release. Live provider, deployed GKE/Temporal, disaster recovery and coding-quality release gates have not been certified. See [release status](docs/release-status.md) for exact limits.

## Quick start

Requires Node.js 24+, npm, and Git. Linux and macOS are the intended clients.

```bash
npm ci
npm run build
node packages/cli/bin/tfvn.js departments
node packages/cli/bin/tfvn.js run 'Explain this project' --mock --json
```

`--mock` is an offline, read-only demonstration. It does not claim to perform inference, edit code, or pass a model review. To install the local executable after building:

```bash
npm link
tfvn
```

Interactive mode requires a TTY. Noninteractive output supports versioned JSON events on stdout and diagnostics on stderr.

## Configure live models

Copy [the trusted configuration example](examples/trusted-config.yaml) to `~/.config/tfvn/config.yaml`, or select it with `--config`. Configure **verified account prices** as `inputPerMillion` and `outputPerMillion` for each provider; admission deliberately blocks when these are missing. The example omits prices because they depend on the endpoint and account.

Supply credentials to the harness process using `DASHSCOPE_API_KEY`, `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`. Never commit credentials. The default model IDs are `qwen3.8-27b`, `gpt-6-astra` and `claude-opus-5-5`; no automatic substitution occurs.

```bash
tfvn doctor
tfvn doctor --live  # Makes small billable model requests.
```

Without `--live`, doctor distinguishes configured credentials from tested model access. Even a successful live probe does not establish account quotas or coding quality.

## Run a coding task

Build a local coding image first. Commands run in a container with no network, no provider credentials, a read-only root filesystem and masked Git metadata.

```bash
docker build -f infra/Dockerfile.sandbox -t tfvn-sandbox:dev .
```

The target repository must have an initial Git commit and a `.tfvn/config.yaml` check profile. For example:

```yaml
schemaVersion: 1
checks:
  - name: tests
    command: [npm, test]
  - name: typecheck
    command: [npm, run, typecheck]
  - name: build
    command: [npm, run, build]
```

Use a project-specific image with dependencies already available. Coding containers cannot install packages from the internet. The supplied image has Node, Python and pytest; it does not contain your application's dependencies or Playwright browsers.

```bash
tfvn run '@dev fix the pagination bug' --allow edit,execute
tfvn run 'Build an account settings page' --allow edit,execute
tfvn run '@designer propose a clearer layout'
tfvn run '@qa check this branch' --allow execute
tfvn run 'Fix pagination' --allow edit,execute --snapshot working --include new-file.ts
```

The default snapshot uses committed tracked content. `--snapshot working` selects current tracked modifications; `--include` explicitly selects untracked files. The source checkout and index are preserved. Ignored files, secrets and symlinks are excluded. Tracked excluded entries block code delivery so exclusion cannot silently become a deletion in a delivered branch.

The result identifies a review worktree, branch, candidate revision, checks, reviews and artifact references. A failed check, unavailable specialist, expired budget, conflicting integration or stale evidence blocks completion. The implementation gets at most three attempts, with GPT revising the approach before the last attempt. There is no automatic merge or production deployment.

Use the [TypeScript](examples/typescript-api) or [Python](examples/python-api) fixture as a small live task. Copy it to a new directory, initialize and commit it with Git, then ask TFVN to fix pagination. Both fixtures intentionally contain a failing boundary test.

## Sessions and publication

```bash
tfvn status <session> --json
tfvn tasks <session> --json
tfvn resume <session>
tfvn run 'Fix pagination' --allow edit,execute --pr
```

`--pr` explicitly requests branch publication and a draft GitHub PR through the host's `gh`/Git credentials. It checks the candidate, remote head and intended base. Retrying reconciles existing branches and PRs. Merging remains a human decision. Use a configured GitHub `origin` and an authenticated `gh` client.

Local state defaults to `~/.local/state/tfvn`; use `--state` or `TFVN_STATE_DIR` to override. SQLite stores events, checkpoints, usage reservations and operation results. Artifact filenames are SHA-256 content addresses. An interrupted side effect with uncertain completion blocks replay until a human inspects the workspace; the harness does not guess that rerunning is harmless.

`tfvn tasks <session>` and `/tasks` show the current run's journal-backed task status, owner, dependencies, waiting or blocking reason, token usage, cost and accepted revision. `--json` emits a schemaVersion 1 `tasks` event containing the versioned projection. Local inspection needs only the journal: no provider credentials, project configuration or edit/execute grants. Legacy runs show unknown status and unrecorded usage/revisions; a legacy graph or model response does not prove acceptance.

New local coding runs use structured delegation by default. Each assignment names its acceptance criteria, deliverables, verification commands and allowed paths. Workers use isolated workspaces and return structured reports; verified handoffs carry changes, evidence, usage and revision identity to dependent workers. Acceptance requires controller verification and integration. Pause, cancellation or a terminal task failure stops new admissions and drains active workers, preserving accepted siblings. Resume retains frozen inputs and workspaces, skips accepted tasks and retries eligible interrupted work; failed or blocked tasks stop admissions until reconciled. Legacy checkpoints continue through their original workflow. Cloud execution currently retains the legacy workflow.

Terminal controls: `/plan`, `/build`, `/test`, `/review`, `/workflow`, `/skill`, `/prompt`, `/team`, `/tasks`, `/diff`, `/context`, `/model`, `/budget`, `/permissions`, `/pause`, `/resume`, `/cancel`. `/model` lists assignments; `/budget` shows spending and limits; edit trusted settings between sessions to change them. `/permissions read,edit,execute` changes the current session's grants. Ctrl-C cancels active work, or exits when idle. `/context` expands detailed event traces. Messages sent during an ordinary run return through the coordinator, preserve existing work, and invalidate earlier requirements and evidence before delivery.

Type `/` to see command suggestions, then keep typing to filter them. Use ↑/↓ to select, Tab to complete, and Esc to dismiss; Enter submits the current input. Autocomplete also suggests subcommands for `/workflow`, `/skill`, and `/prompt`. For example, `/prom` + Tab becomes `/prompt `, then `s` offers `show` and `set`.

## Customize agent behavior

Set a master prompt for all departments and extra instructions for individual agents. Personal defaults live in `~/.config/tfvn/config.yaml` (or `--config` / `TFVN_CONFIG`). Project `.tfvn/config.yaml` accepts the same `prompts` section and overrides individual personal entries:

```yaml
prompts:
  master: |
    Use concise explanations. State assumptions and cite relevant files.
  departments:
    dev: |
      Prefer small changes that follow existing project conventions.
    review: |
      Lead with reproducible correctness issues, ordered by severity.
```

Manage these settings without opening the YAML file:

```bash
tfvn prompt show
tfvn prompt show dev
tfvn prompt set master "Be concise and explain tradeoffs."
tfvn prompt set @dev "Follow the existing naming conventions." --project
tfvn prompt set master --file ./agent-instructions.txt --project
tfvn prompt reset dev --project
```

Use the same commands in the terminal, for example `/prompt set master "Answer in Vietnamese."` or `/prompt show dev`. `show` displays effective guidance, its source, and the department's base role. Quote inline text; `--file` reads multiline UTF-8 text relative to the repository. Commands edit personal settings by default; `--project` selects project settings. Existing YAML comments and unrelated settings are preserved. No model credentials or inference are needed.

Project overrides apply per entry: overriding `dev` preserves other personal department prompts. An empty string (`tfvn prompt set master "" --project`) disables an inherited prompt; `reset` removes the selected layer's entry and restores inheritance. Built-in, project, and personal departments accept guidance. If a custom department is named `master`, address it as `@master`; bare `master` always selects the shared prompt. Master prompts support up to 32,000 characters; each department prompt supports up to 16,000.

Guidance supplements department roles, skills, and task instructions. It does not grant tools, change permissions, or bypass verification. Command changes apply to new runs; restart an open terminal session after editing YAML directly. Resumed runs retain their original prompts, and interrupted workflow-planning turns retain theirs until the next turn. Cloud submissions carry the effective prompt text, so remote agents use the same customization. Prompt-management commands run locally.

## Department skills

Run `tfvn skill list` to see the starter library. The built-in skills are available offline on a fresh install. Choose skills for each department with `tfvn skill assign`, the interactive `/skill assign` command, or a project's `.tfvn/config.yaml`. Departments start with their existing role instructions and receive additional guidance only when you assign it.

```bash
tfvn skill show debugging
tfvn skill assign dev debugging regression-testing
tfvn skill assign qa regression-testing
tfvn skill unassign dev regression-testing
tfvn departments
```

This example project configuration suggests assignments for the twelve built-in departments. Copy the entries that fit your project. Custom departments can use the same skills.

```yaml
departmentSkills:
  assistant: [evidence-synthesis, task-planning]
  planner: [task-planning]
  architect: [architecture-decisions]
  designer: [accessible-ui]
  dev: [feature-implementation, debugging, regression-testing]
  test: [regression-testing, debugging]
  qa: [regression-testing]
  review: [code-review]
  security: [security-review]
  devops: [release-readiness]
  docs: [technical-writing]
  research: [evidence-synthesis]
```

Assignments currently run locally. Your existing personal revisions keep their names and numbers. If you import a skill under a starter name for the first time, the import becomes the next revision and earlier pins keep their original contents.

### Import a custom skill

Import reusable instructions from a local `SKILL.md` file, a folder containing `SKILL.md`, or a Git repository. Skills live alongside workflows in `~/.config/tfvn/library`; `--library <path>` selects another library. A skill needs YAML frontmatter and instructions:

```markdown
---
name: accessibility
description: Check keyboard navigation, focus order and accessible names
---
Inspect the changed UI. Report reproducible accessibility findings with file references.
```

```bash
tfvn skill add ./skills/accessibility
tfvn skill add https://github.com/example/skills.git --path skills/accessibility --ref v1
tfvn skill list
tfvn skill show accessibility
tfvn skill assign dev accessibility
tfvn skill assign review accessibility
tfvn departments
tfvn skill unassign dev accessibility
```

Use the same commands inside the terminal with `/skill`, for example `/skill assign @dev accessibility`. `/team` shows each department's assigned skills. Importing or assigning a skill does not launch an agent and needs no model credentials. `--git` explicitly imports a Git repository, including an absolute local repository path; HTTPS URLs are recognized automatically. Git imports support a branch or tag through `--ref` and record the resolved commit. Repositories containing several skills require one import per skill subdirectory.

Reimporting creates an immutable revision. Run `skill assign` again to select the newest revision for that department; existing assignments stay pinned until changed. `skill show <name> <revision>` inspects an older revision. Built-in, project and personal departments support assignments. Saved workflow revisions retain the skills pinned to their personal department revisions. Each execution freezes skill contents, so updating the library affects future runs and does not change resumed work.

Folder imports include supporting UTF-8 files, which the assigned agent can inspect through the read-only `skill_read` tool. Importing never checks out Git files or runs hooks, filters or scripts. Symlinks, submodules, binary files and oversized bundles are rejected; credential paths are excluded. A bundle may contain up to 100 files, 1 MB per file and 4 MB total, with up to 64,000 characters of primary instructions. Skills provide guidance within existing department scope and run permissions; metadata such as `allowed-tools` does not grant capabilities. Personal skills currently execute locally and are not uploaded to cloud workers.

Project `.tfvn/config.yaml` can assign imported skills using `departmentSkills: {dev: [accessibility]}` or a custom department's `skills: [accessibility]` field. Names resolve to the latest imported revision when a new run starts; `{name: accessibility, revision: 1}` pins a revision. Personal assignments made with `skill assign` override project assignments for that department. The existing top-level `skills` list continues to load shared repository instruction files.

## Reusable personal workflows

Use `/workflow plan <name>` in the terminal to design or revise a workflow with the configured planner model. Continue in plain language, including department mentions. Planning has read authority only; mentions describe the draft and never launch workers. The planner can propose personal departments with their model, instructions, tools and capabilities. The preview includes every stage, pass condition, failure route, retry limit, proposed department revision and required final verification. Unresolved choices prevent saving.

```text
/workflow plan release Develop, then test and security audit in parallel, then prepare operations and infrastructure locally
...continue the planning conversation...
/workflow save
/workflow show release
/workflow run release Fix the pagination boundary bug
```

Saving does not execute anything. Workflows and personal departments live in `~/.config/tfvn/library`; `--library <path>` selects another library. Revisions are immutable, and workflows pin the personal department revisions they use. Personal profiles appear in `tfvn departments`, `/team` and mention routing. IDs cannot shadow built-in or project profiles. Profiles never grant permissions or enable unavailable tools.

The noninteractive equivalents support journaled planning sessions:

```bash
tfvn workflow plan release 'Develop, test and audit, then prepare operations' --json
tfvn workflow plan release 'On validation failure, retry development twice' --session <session>
tfvn workflow save --session <session>
tfvn workflow list
tfvn workflow show release
tfvn workflow run release 'Fix pagination' --allow edit,execute
tfvn run 'Fix pagination' --workflow release --allow edit,execute
```

Select a workflow explicitly for each run. The planner resolves its assignments and allowed paths against the current repository, and `$project` check selectors use that repository's configured checks. Work stages run independent writers concurrently and serialize overlapping paths in declared order. Validation participants inspect one frozen revision with no editing authority. Test gates require recorded command results; review gates require structured assessments with evidence. All participants must succeed before the next stage starts.

Saved failure routes either pause progression or repair an earlier work stage. Selected repair routes default to two retries, shown in the preview. Repairs start from the latest candidate and rerun the target and subsequent stages with fresh evidence. Retry exhaustion, missing permissions, malformed reports, uncertain side effects and unavailable infrastructure block progression and preserve the journal and workspaces. Resume retains completed participants and checks within the current attempt; it does not reset retry counters. A paused rejection requires a new run or deliberate reconciliation, rather than implicit approval.

Every candidate still passes the existing risk classification, repository and baseline checks, independent acceptance checks where required, and mandatory Claude reviewers. Custom department approvals cannot replace those reviewers. `/tasks`, `tfvn tasks` and status JSON include stage, attempt, gate outcome, waiting reason, usage and revisions. New workflow runs use execution checkpoint version 3; older versions retain their original execution paths.

Workflow structure, effective profiles and run inputs stay fixed during execution. Editing the library affects future runs. New instructions during a workflow pause it and require a new run; changing structure requires a new saved revision. Operations and infrastructure stages prepare and validate local changes. Cloud execution, deployment, arbitrary branching and invented runtime stages are outside this version; `--cloud` is rejected for custom workflows.

## Cloud development

```bash
tfvn run 'Fix pagination' --cloud --allow edit,execute
```

Configure the trusted cloud URL and `TFVN_CLOUD_TOKEN` first. A cloud request uploads only the selected portable file snapshot, never Git history or the active checkout. Remote results return patch and evidence artifacts. Downloaded artifacts are hash-verified and retained locally. Applying the patch and re-verifying the integrated local revision are required before publication; automatic cloud-to-local PR delivery is not enabled in this build.

See [cloud operations](docs/cloud-operations.md) for the PostgreSQL/Temporal development stack, GKE Sandbox deployment inputs, cancellation, fencing and restoration procedures. No infrastructure is provisioned by installation or ordinary local use.

## Development

```bash
npm run check
npm run eval:routing
npm run format:check
```

The suite exercises real temporary Git repositories, local fixture commands and HTTP boundaries. Provider tests use recorded wire shapes and scripted inference, not paid model calls. Optional integration tests use a disposable PostgreSQL database (`TEST_DATABASE_URL`), a development Temporal server (`TEMPORAL_TEST_ADDRESS`), and the built sandbox image (`RUN_DOCKER_TESTS=1`). CI enables all three. These integrations were also run locally: 66 tests passed with no skips, including container cancellation, real Temporal activity execution, and PostgreSQL admission across ten repositories. The 120-case routing evaluation measures deterministic ownership and scope hints, not live Qwen intent accuracy.

- [Architecture and API contracts](docs/architecture.md)
- [Adding departments, providers, tools and workflows](docs/extensions.md)
- [Cloud operation and recovery](docs/cloud-operations.md)
- [Release gates and remaining work](docs/release-status.md)
- [Implementation decisions and validation ledger](docs/progress.md)
