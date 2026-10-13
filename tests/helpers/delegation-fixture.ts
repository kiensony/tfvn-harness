import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig } from "../../packages/core/src/config.js";
import { Controller } from "../../packages/core/src/controller.js";
import { Journal } from "../../packages/core/src/journal.js";
import { ArtifactStore } from "../../packages/core/src/artifacts.js";
import { runProcess } from "../../packages/core/src/process.js";
import type { ModelAdapter } from "../../packages/core/src/model.js";

/** Only paid inference is replaced; Git, persistence, tools and checks stay real. */
export async function delegationFixture(
  adapter: ModelAdapter,
  files: Record<string, string> = {
    "sum.cjs": "module.exports = (a,b) => a-b;\n",
    "sum.test.cjs":
      "const assert=require('node:assert/strict');assert.equal(require('./sum.cjs')(2,3),5);\n",
  },
) {
  const root = await mkdtemp(join(tmpdir(), "tfvn-delegation-"));
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
  execFileSync("git", [
    "-C",
    root,
    "config",
    "user.email",
    "test@example.test",
  ]);
  for (const [path, content] of Object.entries(files))
    await writeFile(join(root, path), content);
  execFileSync("git", ["-C", root, "add", "."]);
  execFileSync("git", ["-C", root, "commit", "-qm", "base"]);
  const stateRoot = await mkdtemp(join(tmpdir(), "tfvn-delegation-state-"));
  const journal = new Journal(join(stateRoot, "sessions.sqlite"));
  const session = journal.createSession(root);
  const controller = new Controller({
    repository: root,
    stateRoot,
    journal,
    artifacts: new ArtifactStore(join(stateRoot, "artifacts")),
    config: loadConfig({
      project: {
        checks: [{ name: "regression", command: ["node", "sum.test.cjs"] }],
      },
    }),
    grants: ["read", "edit", "execute"],
    adapter: () => adapter,
    sandbox: {
      identity: "test-only:host-node24",
      available: async () => true,
      run: (r) =>
        runProcess(r.argv, {
          cwd: r.workspace,
          signal: r.signal,
          onOutput: r.onOutput,
        }),
    },
  });
  return { root, stateRoot, journal, session, controller };
}
