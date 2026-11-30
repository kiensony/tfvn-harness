import { z } from "zod";
import {
  assessmentSchema,
  type CheckRun,
  type DepartmentSpec,
  type SessionEvent,
  type Usage,
} from "./contracts.js";
import {
  delegationCriterionSchema,
  delegationTaskSchema,
  delegationPathWithin,
  validateDelegationPlan,
  DelegationTaskStore,
  workerReportSchema,
  type DelegationInput,
} from "./delegation.js";
import {
  executeDelegation,
  integrateDelegation,
} from "./delegation-workflow.js";
import { type Journal } from "./journal.js";
import { type AgentOutput } from "./runtime.js";
import {
  type Snapshot,
  type Workspace,
  WorkspaceService,
  git,
} from "./workspace.js";
import {
  type FrozenWorkflow,
  type FailureRoute,
  type WorkflowStage,
} from "./workflow-library.js";

export const workflowRunPlanSchema = z
  .object({
    criteria: z.array(delegationCriterionSchema).min(1),
    stages: z
      .array(
        z
          .object({
            id: z.string(),
            tasks: z.array(delegationTaskSchema).min(1),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type WorkflowRunPlan = z.infer<typeof workflowRunPlanSchema>;
export const workflowGateSchema = assessmentSchema.extend({
  evidence: z.array(z.string().trim().min(1)).min(1),
});
export type WorkflowGate = z.infer<typeof workflowGateSchema>;
export interface WorkflowMember {
  generation?: number;
  usageByGeneration?: Record<string, Usage>;
  workspace?: Workspace;
  checks: CheckRun[];
  outcome?: "passed" | "rejected" | "blocked";
  assessment?: WorkflowGate;
  report?: z.infer<typeof workerReportSchema>;
  evidence: string[];
  usage: Usage;
  reason?: string;
}
export interface StageAttempt {
  stage: string;
  attempt: number;
  runId: string;
  inputRevision: string;
  revision?: string;
  workspace?: Workspace;
  outcome: "running" | "passed" | "rejected" | "blocked";
  reason?: string;
  workRejection?: string;
  members: Record<string, WorkflowMember>;
}
export interface CustomWorkflowState {
  frozen: FrozenWorkflow;
  departments: Record<string, DepartmentSpec>;
  plan?: WorkflowRunPlan;
  cursor: number;
  attempt: number;
  retries: Record<string, number>;
  attempts: StageAttempt[];
  findings?: string;
  waitingReason?: string;
  finalRejected?: string;
  verificationAttempt?: number;
  reviewGenerations?: Record<string, number>;
}
export function validateWorkflowRunPlan(
  raw: unknown,
  state: CustomWorkflowState,
): WorkflowRunPlan {
  const plan = workflowRunPlanSchema.parse(raw);
  const criteria = new Set(plan.criteria.map((c) => c.id));
  if (criteria.size !== plan.criteria.length)
    throw new Error("Duplicate criterion ID");
  const definition = state.frozen.definition;
  if (
    plan.stages.length !== definition.stages.length ||
    new Set(plan.stages.map((s) => s.id)).size !== plan.stages.length
  )
    throw new Error("Run plan must preserve every saved stage");
  plan.stages = definition.stages.map((stage) => {
    const resolved = plan.stages.find((s) => s.id === stage.id);
    if (
      !resolved ||
      resolved.tasks.length !== stage.participants.length ||
      new Set(resolved.tasks.map((t) => t.id)).size !== resolved.tasks.length
    )
      throw new Error(`Run plan must preserve participants: ${stage.id}`);
    const tasks = stage.participants.map((participant) => {
      const task = resolved.tasks.find((t) => t.id === participant.id);
      if (
        !task ||
        task.department !== participant.department.id ||
        task.criteria.some((id) => !criteria.has(id)) ||
        task.dependencies.length
      )
        throw new Error(
          `Invalid assignment for saved participant: ${participant.id}`,
        );
      return {
        ...task,
        instructions: `${stage.instructions}\n${participant.instructions}\n${task.instructions}`,
      };
    });
    // Conflicting writers see earlier contributions in declared order.
    for (const [index, task] of tasks.entries()) {
      if (
        stage.kind !== "work" ||
        state.departments[task.department]!.scope !== "write"
      )
        continue;
      task.dependencies = tasks
        .slice(0, index)
        .filter(
          (previous) =>
            state.departments[previous.department]!.scope === "write" &&
            previous.allowedPaths.some((a) =>
              task.allowedPaths.some(
                (b) => delegationPathWithin(a, b) || delegationPathWithin(b, a),
              ),
            ),
        )
        .map((previous) => previous.id);
    }
    const writers = tasks.filter(
      (t) =>
        stage.kind === "work" &&
        state.departments[t.department]!.scope === "write",
    );
    if (writers.length)
      validateDelegationPlan(
        { criteria: plan.criteria, tasks: writers },
        state.departments,
      );
    return { id: stage.id, tasks };
  });
  return plan;
}

export interface CustomWorkflowExecution {
  state: CustomWorkflowState;
  journal: Journal;
  sessionId: string;
  runId: string;
  request: string;
  workspaces: WorkspaceService;
  snapshot: Snapshot;
  revision: string;
  workspace?: Workspace;
  concurrency: number;
  signal: AbortSignal;
  save: () => void;
  onEvent?: (event: SessionEvent) => void;
  parse: (text: string) => unknown;
  perform: (
    department: string,
    id: string,
    input: DelegationInput,
    workspace: string,
    readOnly: boolean,
    dependencies: string[],
  ) => Promise<AgentOutput>;
  check: (name: string, revision: string, id: string) => Promise<CheckRun>;
  checkNames: string[];
}
/** Returns false only for an ordinary rejection with a saved pause/exhausted route. */
export function routeWorkflowFailure(
  state: CustomWorkflowState,
  key: string,
  route: FailureRoute,
  findings: string,
): boolean {
  state.findings = findings;
  if (route.action === "pause") {
    state.waitingReason = `Workflow paused after ${key}: ${findings}`;
    return false;
  }
  const retries = state.retries[key] ?? 0;
  if (retries >= route.retries) {
    state.waitingReason = `Workflow retry limit reached after ${key}: ${findings}`;
    return false;
  }
  state.retries[key] = retries + 1;
  state.attempt++;
  state.cursor = state.frozen.definition.stages.findIndex(
    (s) => s.id === route.stage,
  );
  delete state.waitingReason;
  delete state.finalRejected;
  return true;
}

/** All gates are bound to the immutable input of their stage attempt. */
export async function executeCustomStages(
  o: CustomWorkflowExecution,
): Promise<{ workspace: Workspace; revision: string }> {
  const s = o.state;
  let revision = o.revision,
    workspace = o.workspace;
  const emit = (type: string, payload: object) => {
    const event = o.journal.append(o.sessionId, type, {
      schemaVersion: 1,
      workflow: s.frozen.definition.name,
      workflowRevision: s.frozen.definition.revision,
      ...payload,
    });
    o.onEvent?.(event);
  };
  while (s.cursor < s.frozen.definition.stages.length) {
    o.signal.throwIfAborted();
    const stage = s.frozen.definition.stages[s.cursor]!;
    let attempt = s.attempts.find(
      (a) => a.stage === stage.id && a.attempt === s.attempt,
    );
    if (!attempt) {
      attempt = {
        stage: stage.id,
        attempt: s.attempt,
        runId: `${o.runId}:stage-${stage.id}-${s.attempt}`,
        inputRevision: revision,
        outcome: "running",
        members: {},
      };
      s.attempts.push(attempt);
      o.save();
    }
    if (attempt.revision) {
      revision = attempt.revision;
      workspace = attempt.workspace;
    }
    if (attempt.outcome === "rejected") {
      const findings = attempt.reason ?? "Stage rejected";
      if (!routeWorkflowFailure(s, stage.id, stage.onFailure, findings)) {
        o.save();
        throw new Error(s.waitingReason);
      }
      o.save();
      emit("workflow.repair", {
        stage: stage.id,
        attempt: s.attempt,
        revision,
        findings,
        target: s.frozen.definition.stages[s.cursor]!.id,
      });
      continue;
    }
    if (attempt.outcome === "passed") {
      s.cursor++;
      o.save();
      continue;
    }
    delete s.waitingReason;
    attempt.outcome = "running";
    delete attempt.reason;
    const current = attempt;
    const prefix = current.runId.slice(o.runId.length + 1);
    const tasks = s.plan!.stages[s.cursor]!.tasks;
    emit("workflow.stage", {
      stage: stage.id,
      attempt: current.attempt,
      revision: current.inputRevision,
      outcome: "running",
    });
    try {
      const readers = tasks.filter(
        (t) =>
          stage.kind === "validation" ||
          s.departments[t.department]!.scope === "read",
      );
      const writers = tasks.filter((t) => !readers.includes(t));
      const store = new DelegationTaskStore(
        o.journal,
        o.sessionId,
        current.runId,
        o.onEvent,
      );
      const integrate = (commits: string[], label: string) =>
        integrateDelegation({
          journal: o.journal,
          sessionId: o.sessionId,
          runId: current.runId,
          service: o.workspaces,
          snapshot: o.snapshot,
          inputRevision: current.inputRevision,
          commits,
          label,
          signal: o.signal,
          // Integration failures never silently become successful validations or consume repairs.
          resolve: async () => {
            throw new Error(
              "Workflow integration conflict; reconcile preserved workspace before resuming",
            );
          },
        });
      const writerWork = async () => {
        if (!writers.length) return;
        if (current.revision) {
          if (current.workRejection) {
            current.outcome = "rejected";
            current.reason = current.workRejection;
          }
          return;
        }
        try {
          const integrated = await executeDelegation({
            journal: o.journal,
            sessionId: o.sessionId,
            runId: current.runId,
            request: `${o.request}\nRepair findings: ${s.findings ?? "none"}`,
            plan: { criteria: s.plan!.criteria, tasks: writers },
            design: JSON.stringify(s.frozen.definition),
            store,
            workspaces: o.workspaces,
            snapshot: o.snapshot,
            inputRevision: current.inputRevision,
            concurrency: o.concurrency,
            signal: o.signal,
            parse: o.parse,
            perform: (department, id, input, root, dependencies) =>
              o.perform(
                department,
                `${prefix}:${id}`,
                input,
                root,
                false,
                dependencies,
              ),
            integrate,
          });
          current.workspace = integrated.workspace;
          current.revision = integrated.revision;
          o.save();
        } catch (error) {
          const records = store.list();
          if (
            !records.some((r) => r.report?.outcome === "failed") ||
            records.some(
              (r) =>
                r.status === "interrupted" ||
                (r.status === "blocked" &&
                  r.report?.outcome !== "failed" &&
                  !r.reason?.startsWith("Dependency")),
            )
          )
            throw error;
          const accepted = records.flatMap((r) =>
            r.handoff?.contributionCommit ? [r.handoff.contributionCommit] : [],
          );
          const integrated = await integrate(accepted, "partial");
          current.workspace = integrated.workspace;
          current.revision = integrated.revision;
          current.reason = records
            .filter((r) => r.report?.outcome === "failed")
            .map((r) => r.reason)
            .join("; ");
          current.workRejection = current.reason;
          current.outcome = "rejected";
          o.save();
        }
      };
      const readParticipant = async (task: (typeof tasks)[number]) => {
        const member = (current.members[task.id] ??= {
          checks: [],
          evidence: [],
          usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
        });
        if (member.outcome === "passed" || member.outcome === "rejected")
          return;
        if (!member.workspace) {
          member.workspace = await o.workspaces.create(
            o.snapshot,
            `${prefix}-${task.id}`,
            current.inputRevision,
          );
          o.save();
        }
        await o.workspaces.assertClean(member.workspace);
        if (
          (await git(member.workspace.path, ["rev-parse", "HEAD"])).trim() !==
          current.inputRevision
        )
          throw new Error(
            "Validation revision changed; reconciliation required",
          );
        const participant = stage.participants.find((p) => p.id === task.id)!;
        const checkNames =
          participant.validation?.kind === "tests"
            ? [
                ...new Set(
                  participant.validation.checks.flatMap((name) =>
                    name === "$project" ? o.checkNames : [name],
                  ),
                ),
              ]
            : [];
        for (const name of checkNames) {
          if (!o.checkNames.includes(name))
            throw new Error(`Missing configured check: ${name}`);
          if (
            member.checks.some(
              (c) => c.name === name && c.status !== "unavailable",
            )
          )
            continue;
          member.checks = member.checks.filter((c) => c.name !== name);
          const check = await o.check(
            name,
            current.inputRevision,
            `${prefix}-${task.id}`,
          );
          member.checks.push(check);
          o.save();
          if (check.status === "unavailable")
            throw new Error(`Workflow check unavailable: ${name}`);
        }
        const contract =
          stage.kind === "validation"
            ? `WORKFLOW GATE: Return ONLY JSON matching ${JSON.stringify(z.toJSONSchema(workflowGateSchema))}. Independently inspect the frozen candidate. Cite file/line or observed command evidence. Approve only when every pass condition is satisfied. No edits.`
            : `READ-ONLY WORK REPORT: Return ONLY JSON matching ${JSON.stringify(z.toJSONSchema(workerReportSchema))}. Inspect and advise without editing.`;
        const input: DelegationInput = {
          prompt: `Request: ${o.request}\nStage: ${stage.id}\nAssignment: ${JSON.stringify(task)}\nFrozen candidate: ${current.inputRevision}\nMachine checks: ${JSON.stringify(member.checks)}\nRepair findings: ${s.findings ?? "none"}`,
          extra: contract,
          context: "",
          criteria: s.plan!.criteria,
          dependencyHandoffs: [],
        };
        const generation = member.generation ?? 0;
        const taskId = `${prefix}:read-${task.id}-${generation}`;
        let output: AgentOutput;
        try {
          output = await o.perform(
            task.department,
            taskId,
            input,
            member.workspace.path,
            true,
            [],
          );
        } finally {
          const checkpoint = o.journal.checkpoint<{ usage: Usage }>(
            o.sessionId,
            `agent:${o.runId}:${taskId}`,
          );
          if (checkpoint) {
            member.usageByGeneration ??= {};
            member.usageByGeneration[String(generation)] = checkpoint.usage;
            member.usage = Object.values(member.usageByGeneration).reduce(
              (total, usage) => ({
                inputTokens: total.inputTokens + usage.inputTokens,
                outputTokens: total.outputTokens + usage.outputTokens,
                cost: total.cost + usage.cost,
              }),
              { inputTokens: 0, outputTokens: 0, cost: 0 },
            );
            o.save();
          }
        }
        member.evidence = output.artifacts;
        await o.workspaces.assertClean(member.workspace);
        if (
          (await git(member.workspace.path, ["rev-parse", "HEAD"])).trim() !==
          current.inputRevision
        )
          throw new Error("Validator changed candidate revision");
        if (stage.kind === "validation") {
          try {
            member.assessment = workflowGateSchema.parse(o.parse(output.text));
          } catch {
            member.generation = (member.generation ?? 0) + 1;
            throw new Error("Malformed structured workflow gate report");
          }
          member.outcome =
            member.assessment.verdict === "blocked"
              ? "blocked"
              : member.checks.some(
                    (c) =>
                      c.status !== "passed" ||
                      c.exitCode !== 0 ||
                      !c.evidence.length,
                  ) ||
                  member.assessment.verdict !== "approved" ||
                  member.assessment.findings.some((f) => f.blocking)
                ? "rejected"
                : "passed";
        } else {
          try {
            member.report = workerReportSchema.parse(o.parse(output.text));
          } catch {
            member.generation = (member.generation ?? 0) + 1;
            throw new Error("Malformed structured advisory report");
          }
          member.outcome =
            member.report.outcome === "completed"
              ? "passed"
              : member.report.outcome === "failed"
                ? "rejected"
                : "blocked";
        }
        member.reason = member.assessment?.summary ?? member.report?.summary;
        // Explicit resume may retry a completed read-only block with fresh inference.
        // Interrupted or uncertain runtime operations keep their existing generation.
        if (member.outcome === "blocked")
          member.generation = (member.generation ?? 0) + 1;
        o.save();
        emit("workflow.gate", {
          stage: stage.id,
          participant: task.id,
          department: task.department,
          attempt: current.attempt,
          revision: current.inputRevision,
          outcome: member.outcome,
          assessment: member.assessment,
          checks: member.checks,
          evidence: member.evidence,
          usage: member.usage,
        });
        if (member.outcome === "blocked")
          throw new Error(`Workflow participant blocked: ${member.reason}`);
      };
      // Drain every admitted participant before saving a stage transition or releasing the session lease.
      const readerSlots =
        o.concurrency - Math.min(writers.length, o.concurrency);
      const readerWork = async (slots: number) => {
        for (let start = 0; start < readers.length; start += slots) {
          o.signal.throwIfAborted();
          const group = await Promise.allSettled(
            readers.slice(start, start + slots).map(readParticipant),
          );
          const error = group.find((r) => r.status === "rejected");
          if (error?.status === "rejected") throw error.reason;
        }
      };
      const settled =
        readerSlots > 0
          ? await Promise.allSettled([writerWork(), readerWork(readerSlots)])
          : await Promise.allSettled([
              (async () => {
                await writerWork();
                await readerWork(o.concurrency);
              })(),
            ]);
      if (current.revision) {
        revision = current.revision;
        workspace = current.workspace;
      }
      const error = settled.find((r) => r.status === "rejected");
      if (error?.status === "rejected") throw error.reason;
      o.signal.throwIfAborted();
      if (!workspace) {
        workspace = await o.workspaces.create(o.snapshot, prefix, revision);
      }
      current.workspace = workspace;
      current.revision = revision;
      const rejected = Object.entries(current.members).filter(
        ([, m]) => m.outcome === "rejected",
      );
      if (current.outcome === "rejected" || rejected.length) {
        current.outcome = "rejected";
        current.reason = [
          current.reason,
          ...rejected.map(
            ([id, m]) =>
              `${id}: ${JSON.stringify({ assessment: m.assessment, checks: m.checks, report: m.report })}`,
          ),
        ]
          .filter(Boolean)
          .join("\n");
      } else {
        current.outcome = "passed";
        s.cursor++;
      }
      o.save();
      emit("workflow.stage", {
        stage: stage.id,
        attempt: current.attempt,
        revision,
        outcome: current.outcome,
      });
    } catch (error) {
      current.outcome = "blocked";
      current.reason = error instanceof Error ? error.message : String(error);
      s.waitingReason = current.reason;
      o.save();
      emit("workflow.stage", {
        stage: stage.id,
        attempt: current.attempt,
        revision,
        outcome: "blocked",
        waitingReason: current.reason,
      });
      throw error;
    }
  }
  if (!workspace)
    workspace = await o.workspaces.create(
      o.snapshot,
      "workflow-candidate",
      revision,
    );
  return { workspace, revision };
}
