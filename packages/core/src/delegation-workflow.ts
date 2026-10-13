import { randomUUID } from "node:crypto";
import { z } from "zod";
import { digest } from "./artifacts.js";
import { type Usage, type ReviewVerdict } from "./contracts.js";
import {
  DelegationTaskStore,
  workerReportSchema,
  delegationPathWithin,
  type DelegationInput,
  type DelegationPlan,
  type DelegationTaskRecord,
} from "./delegation.js";
import { Journal } from "./journal.js";
import { type AgentOutput } from "./runtime.js";
import { runDelegationGraph, DelegationTaskError } from "./scheduler.js";
import {
  WorkspaceService,
  git,
  type Workspace,
  type Snapshot,
} from "./workspace.js";

export interface DelegationExecution {
  journal: Journal;
  sessionId: string;
  runId: string;
  request: string;
  plan: DelegationPlan;
  design: string;
  store: DelegationTaskStore;
  workspaces: WorkspaceService;
  snapshot: Snapshot;
  /** Candidate inherited from the previous workflow stage. Legacy runs use the snapshot. */
  inputRevision?: string;
  concurrency: number;
  signal: AbortSignal;
  perform: (
    department: string,
    id: string,
    input: DelegationInput,
    workspace: string,
    dependencies: string[],
  ) => Promise<AgentOutput>;
  parse: (text: string) => unknown;
  integrate: (
    commits: string[],
    label: string,
  ) => Promise<{ workspace: Workspace; revision: string }>;
}
export const workerContract = `WORKER REPORT CONTRACT: Implement only the assigned task within allowedPaths. Return ONLY JSON matching ${JSON.stringify(z.toJSONSchema(workerReportSchema))}. Completion is verified by the controller.`;

async function workingSnapshot(service: WorkspaceService, ws: Workspace) {
  await service.assertMetadata(ws);
  const untracked = (
    await git(ws.path, ["ls-files", "--others", "--exclude-standard", "-z"])
  )
    .split("\0")
    .filter(Boolean);
  const snapshot = await new WorkspaceService(
    ws.path,
    service.root,
    service.secretPaths,
  ).snapshot({ tracked: "working", untracked });
  if (snapshot.manifest.excluded.length)
    throw new Error("Contribution contains protected or unsupported files");
  return snapshot;
}
/** Both endpoints of renames/copies are policy-relevant; deletions remain visible. */
export async function contributionPaths(
  root: string,
  from: string,
  to: string,
): Promise<string[]> {
  const entries = (
    await git(root, ["diff", "--name-status", "-z", "--find-renames", from, to])
  ).split("\0");
  const paths: string[] = [];
  for (let i = 0; i < entries.length && entries[i];) {
    const status = entries[i++]!;
    paths.push(entries[i++]!);
    if (/^[RC]/.test(status)) paths.push(entries[i++]!);
  }
  return [...new Set(paths)].sort();
}
export async function executeDelegation(o: DelegationExecution) {
  const ordered = o.plan.tasks;
  const result = await runDelegationGraph({
    tasks: ordered,
    store: o.store,
    concurrency: o.concurrency,
    signal: o.signal,
    run: async (record: DelegationTaskRecord) => {
      let r = record;
      const persist = () => o.store.save(r);
      try {
        const ancestors = new Set<string>();
        const add = (id: string) => {
          for (const dep of ordered.find((t) => t.id === id)!.dependencies) {
            add(dep);
            ancestors.add(dep);
          }
        };
        add(r.assignment.id);
        const handoffs = ordered
          .filter((t) => ancestors.has(t.id))
          .map((t) => o.store.get(t.id)!.handoff!);
        if (!r.workspace) {
          const commits = handoffs.flatMap((h) =>
            h.contributionCommit ? [h.contributionCommit] : [],
          );
          const base = commits.length
            ? (await o.integrate(commits, `dependencies-${r.assignment.id}`))
                .revision
            : (o.inputRevision ?? o.snapshot.commit);
          r = {
            ...r,
            workspace: await o.workspaces.create(
              o.snapshot,
              r.assignment.id,
              base,
            ),
            inputRevision: base,
          };
          persist();
        }
        if (!r.input) {
          const criteria = o.plan.criteria.filter((c) =>
            r.assignment.criteria.includes(c.id),
          );
          const prompt = `Original request: ${o.request}\nAssignment: ${JSON.stringify(r.assignment)}\nAcceptance criteria: ${JSON.stringify(criteria)}\nFrozen design guidance: ${o.design}\nAccepted dependency handoffs: ${JSON.stringify(handoffs)}`;
          r = {
            ...r,
            input: {
              prompt,
              extra: workerContract,
              context: "",
              criteria,
              design: o.design,
              dependencyHandoffs: handoffs,
            },
          };
          persist();
        }
        if (!r.report) {
          const output = await o.perform(
            r.assignment.department,
            `impl-${r.assignment.id}`,
            r.input!,
            r.workspace!.path,
            r.assignment.dependencies.map((id) => `${o.runId}:impl-${id}`),
          );
          try {
            r = {
              ...r,
              report: workerReportSchema.parse(o.parse(output.text)),
              usage: output.usage,
            };
          } catch {
            throw new DelegationTaskError(
              "blocked",
              "Malformed worker report; contribution requires reconciliation",
            );
          }
          persist();
        }
        if (r.report!.outcome !== "completed")
          return {
            ...r,
            status: r.report!.outcome,
            reason: [r.report!.summary, ...r.report!.blockers].join("; "),
          };
        await o.workspaces.assertMetadata(r.workspace!);
        const current = (
          await git(r.workspace!.path, ["rev-parse", "HEAD"])
        ).trim();
        const snapshot = await workingSnapshot(o.workspaces, r.workspace!);
        if (!r.commitIntent) {
          if (current !== r.inputRevision)
            throw new DelegationTaskError(
              "blocked",
              "Worker changed HEAD; contribution requires reconciliation",
            );
          r = {
            ...r,
            commitIntent: {
              tree: snapshot.tree,
              message: `TFVN: delegation ${o.runId}:${r.assignment.id}`,
              parentRevision: r.inputRevision,
            },
          };
          persist();
        }
        const intent = r.commitIntent!;
        if (snapshot.tree !== intent.tree)
          throw new DelegationTaskError(
            "blocked",
            "Workspace differs from recorded commit intent",
          );
        const paths = await contributionPaths(
          r.workspace!.path,
          r.inputRevision!,
          intent.tree,
        );
        if (
          paths.some(
            (path) =>
              !r.assignment.allowedPaths.some((scope) =>
                delegationPathWithin(path, scope),
              ),
          )
        )
          throw new DelegationTaskError(
            "blocked",
            `Contribution outside allowedPaths: ${paths.join(", ")}`,
          );
        let revision = current;
        if (current !== r.inputRevision) {
          const metadata = (
            await git(r.workspace!.path, [
              "show",
              "-s",
              "--format=%T%n%P%n%B",
              current,
            ])
          ).trimEnd();
          if (
            metadata !==
              `${intent.tree}\n${r.inputRevision}\n${intent.message}` ||
            (intent.commit && intent.commit !== current)
          )
            throw new DelegationTaskError(
              "blocked",
              "Ambiguous contribution commit; reconciliation required",
            );
          // Workspace bytes and controller commit provenance are proven before repairing a stale index.
          await git(r.workspace!.path, ["reset", "--mixed", current]);
        } else
          revision = await o.workspaces.commit(r.workspace!, intent.message);
        const committedHead = (
          await git(r.workspace!.path, ["rev-parse", "HEAD"])
        ).trim();
        const committedMetadata = (
          await git(r.workspace!.path, [
            "show",
            "-s",
            "--format=%T%n%P%n%B",
            revision,
          ])
        ).trimEnd();
        const matchesIntent = paths.length
          ? revision !== r.inputRevision &&
            committedMetadata ===
              `${intent.tree}\n${r.inputRevision}\n${intent.message}`
          : revision === r.inputRevision &&
            (
              await git(r.workspace!.path, ["rev-parse", `${revision}^{tree}`])
            ).trim() === intent.tree;
        if (committedHead !== revision || !matchesIntent)
          throw new DelegationTaskError(
            "blocked",
            "Committed contribution differs from recorded intent; reconciliation required",
          );
        r = { ...r, commitIntent: { ...intent, commit: revision } };
        persist();
        await o.workspaces.assertClean(r.workspace!);
        const checkpoint = o.journal.checkpoint<{ artifacts: string[] }>(
          o.sessionId,
          `agent:${o.runId}:impl-${r.assignment.id}`,
        );
        return {
          ...r,
          status: "accepted",
          handoff: {
            taskId: r.assignment.id,
            department: r.assignment.department,
            dependencies: r.assignment.dependencies,
            report: r.report!,
            inputRevision: r.inputRevision!,
            ...(paths.length ? { contributionCommit: revision } : {}),
            changedPaths: paths,
            evidence: checkpoint?.artifacts ?? [],
            usage: r.usage,
          },
        };
      } catch (error) {
        const checkpoint = o.journal.checkpoint<{ usage: Usage }>(
          o.sessionId,
          `agent:${o.runId}:impl-${r.assignment.id}`,
        );
        if (checkpoint) {
          r = { ...r, usage: checkpoint.usage };
          persist();
        }
        if (error instanceof DelegationTaskError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new DelegationTaskError(
          /uncertain|reconcil|metadata|protected/i.test(message)
            ? "blocked"
            : "interrupted",
          message,
        );
      }
    },
  });
  if (result.status !== "accepted")
    throw new Error(result.reason ?? `Delegation ${result.status}`);
  const commits = ordered.flatMap((t) => {
    const h = o.store.get(t.id)!.handoff!;
    return h.contributionCommit ? [h.contributionCommit] : [];
  });
  return o.integrate(commits, "candidate");
}

const queues = new Map<string, Promise<unknown>>();
/** Serialize integrations in-process, then acquire the existing cross-process repository lease. */
export async function integrateDelegation(o: {
  journal: Journal;
  sessionId: string;
  runId: string;
  service: WorkspaceService;
  snapshot: Snapshot;
  inputRevision?: string;
  commits: string[];
  label: string;
  signal?: AbortSignal;
  resolve: (
    workspace: Workspace,
    conflicts: string[],
    id: string,
    signal: AbortSignal,
  ) => Promise<void>;
}) {
  const key = `integration:${o.service.repository}`;
  const previous = queues.get(key) ?? Promise.resolve();
  const pending = previous
    .catch(() => {})
    .then(async () => {
      const owner = randomUUID();
      if (!o.journal.acquire(key, owner, 300000))
        throw new Error("Another repository integration is running");
      const leaseAbort = new AbortController();
      const signal = AbortSignal.any([
        leaseAbort.signal,
        o.signal ?? new AbortController().signal,
      ]);
      const assertLease = () => {
        signal.throwIfAborted();
        try {
          if (!o.journal.renew(key, owner, 300000))
            throw new Error("Lost repository integration lease");
        } catch (error) {
          leaseAbort.abort(error);
          throw error;
        }
      };
      const renewal = setInterval(() => {
        try {
          assertLease();
        } catch {
          /* Abort the resolver; all subsequent mutations check this signal. */
        }
      }, 15000);
      renewal.unref();
      const operation = `delegation-integration:${o.runId}:${o.label}:${digest(o.inputRevision ? { commits: o.commits, inputRevision: o.inputRevision } : o.commits)}`;
      try {
        const state = o.journal.beginOperation(
          operation,
          digest({
            snapshot: o.snapshot.id,
            commits: o.commits,
            ...(o.inputRevision ? { inputRevision: o.inputRevision } : {}),
          }),
        );
        if (state === "done") {
          const result = o.journal.operationResult<{
            workspace: Workspace;
            revision: string;
          }>(operation)!;
          await o.service.assertClean(result.workspace);
          if (
            (await git(result.workspace.path, ["rev-parse", "HEAD"])).trim() !==
            result.revision
          )
            throw new Error(
              "Integrated candidate changed; reconciliation required",
            );
          return result;
        }
        if (state === "uncertain")
          throw new Error(
            "Uncertain integration operation; reconcile workspace before resuming",
          );
        assertLease();
        const workspace = await o.service.create(
          o.snapshot,
          o.label,
          o.inputRevision,
        );
        o.journal.saveCheckpoint(o.sessionId, operation, {
          workspace,
          commits: o.commits,
          index: 0,
        });
        for (const [index, commit] of o.commits.entries()) {
          o.journal.saveCheckpoint(o.sessionId, operation, {
            workspace,
            commits: o.commits,
            index,
            commit,
          });
          assertLease();
          try {
            await git(workspace.path, ["cherry-pick", commit], {
              env: {
                GIT_COMMITTER_NAME: "TFVN Harness",
                GIT_COMMITTER_EMAIL: "tfvn@localhost",
              },
            });
          } catch (error) {
            const conflicts = (
              await git(workspace.path, [
                "diff",
                "--name-only",
                "--diff-filter=U",
                "-z",
              ])
            )
              .split("\0")
              .filter(Boolean);
            if (!conflicts.length) throw error;
            assertLease();
            await o.resolve(
              workspace,
              conflicts,
              `${o.label}-${index}`,
              signal,
            );
            assertLease();
            await git(workspace.path, ["reset", "--mixed", "HEAD"]);
            assertLease();
            await o.service.commit(
              workspace,
              `TFVN: resolve ${o.label} ${index}`,
            );
          }
          await o.service.assertClean(workspace);
        }
        const result = {
          workspace,
          revision: (await git(workspace.path, ["rev-parse", "HEAD"])).trim(),
        };
        assertLease();
        o.journal.finishOperation(operation, result);
        return result;
      } finally {
        clearInterval(renewal);
        o.journal.release(key, owner);
      }
    });
  queues.set(key, pending);
  try {
    return await pending;
  } finally {
    if (queues.get(key) === pending) queues.delete(key);
  }
}

export interface RepairGroup {
  department: string;
  assignments: DelegationTaskRecord["assignment"][];
  reviews: ReviewVerdict[];
  integration: boolean;
}

/** Partition findings before constructing model input; ownership is not just a dispatch choice. */
export function repairGroups(
  records: DelegationTaskRecord[],
  reviews: ReviewVerdict[],
  ambiguous: boolean,
  integrator: string,
): RepairGroup[] {
  const groups = new Map<string, RepairGroup>();
  const groupFor = (department: string, integration = false) => {
    let group = groups.get(department);
    if (!group) {
      group = { department, assignments: [], reviews: [], integration };
      groups.set(department, group);
    }
    group.integration ||= integration;
    return group;
  };
  if (ambiguous) groupFor(integrator, true);
  for (const review of reviews) {
    const findings = review.findings.filter((f) => f.blocking);
    if (review.verdict !== "approved" && !findings.length)
      groupFor(integrator, true).reviews.push(review);
    for (const finding of findings) {
      const owner = finding.file
        ? records
            .filter((r) => r.handoff?.changedPaths.includes(finding.file!))
            .at(-1)
        : undefined;
      const group = groupFor(
        owner?.assignment.department ?? integrator,
        !owner,
      );
      if (
        owner &&
        !group.assignments.some((task) => task.id === owner.assignment.id)
      )
        group.assignments.push(owner.assignment);
      let assignedReview = group.reviews.find((item) => item.id === review.id);
      if (!assignedReview) {
        assignedReview = { ...review, findings: [] };
        group.reviews.push(assignedReview);
      }
      assignedReview.findings.push(finding);
    }
  }
  return [...groups.values()];
}

export function repairOwners(
  records: DelegationTaskRecord[],
  reviews: ReviewVerdict[],
  ambiguous: boolean,
  integrator: string,
): string[] {
  return repairGroups(records, reviews, ambiguous, integrator).map(
    (group) => group.department,
  );
}
