import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import {
  type DepartmentSpec,
  type SessionEvent,
  type Usage,
} from "./contracts.js";
import { departments } from "./departments.js";
import { Journal } from "./journal.js";
import { type CustomWorkflowState } from "./custom-workflow.js";

const nonempty = z
  .string()
  .refine((value) => value.trim().length > 0, "Must not be blank");
const strings = z.array(nonempty);
const uniqueStrings = strings.refine(
  (value) => new Set(value).size === value.length,
  "Duplicate ID",
);
export const delegationCriterionSchema = z
  .object({ id: nonempty, text: nonempty })
  .strict();
export type DelegationCriterion = z.infer<typeof delegationCriterionSchema>;

/** Scopes are literal repository-relative paths, never globs or OS paths. */
export function normalizeDelegationPath(path: string): string {
  if (path === ".") return path;
  if (
    !path ||
    path !== path.trim() ||
    /[\\:\u0000-\u001f\u007f*?]/.test(path) ||
    path.startsWith("/")
  )
    throw new Error(
      `Invalid repository-relative scope: ${JSON.stringify(path)}`,
    );
  const normalized = path.endsWith("/") ? path.slice(0, -1) : path;
  if (
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error(
      `Invalid repository-relative scope: ${JSON.stringify(path)}`,
    );
  return normalized;
}
const pathSchema = nonempty.transform((path, ctx) => {
  try {
    return normalizeDelegationPath(path);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: (error as Error).message });
    return z.NEVER;
  }
});
export const delegationTaskSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    department: nonempty,
    dependencies: uniqueStrings,
    instructions: nonempty,
    criteria: uniqueStrings.min(1),
    deliverables: strings.min(1),
    verification: strings.min(1),
    allowedPaths: z.array(pathSchema).min(1),
  })
  .strict();
export type DelegationTask = z.infer<typeof delegationTaskSchema>;
export const delegationPlanSchema = z
  .object({
    criteria: z.array(delegationCriterionSchema).min(1),
    tasks: z.array(delegationTaskSchema).min(1).max(24),
  })
  .strict();
export type DelegationPlan = z.infer<typeof delegationPlanSchema>;

export function delegationPathWithin(path: string, scope: string): boolean {
  return scope === "." || path === scope || path.startsWith(`${scope}/`);
}
export function validateDelegationPlan(
  raw: unknown,
  registry: Record<string, DepartmentSpec> = departments,
): DelegationPlan {
  const plan = delegationPlanSchema.parse(raw);
  const criteria = new Set(plan.criteria.map((c) => c.id));
  if (criteria.size !== plan.criteria.length)
    throw new Error("Duplicate criterion ID");
  const byId = new Map(plan.tasks.map((task) => [task.id, task]));
  if (byId.size !== plan.tasks.length) throw new Error("Duplicate task ID");
  for (const task of plan.tasks) {
    const owner = Object.hasOwn(registry, task.department)
      ? registry[task.department]
      : undefined;
    if (
      !owner ||
      owner.scope !== "write" ||
      !owner.capabilities.includes("edit")
    )
      throw new Error(
        `Unknown or unwritable task department: ${task.department}`,
      );
    for (const dependency of task.dependencies)
      if (!byId.has(dependency))
        throw new Error(`Unknown dependency: ${dependency}`);
    for (const criterion of task.criteria)
      if (!criteria.has(criterion))
        throw new Error(`Unknown criterion: ${criterion}`);
  }
  const ordered: DelegationTask[] = [];
  const remaining = new Set(byId.keys());
  while (remaining.size) {
    const ready = plan.tasks.find(
      (task) =>
        remaining.has(task.id) &&
        task.dependencies.every((id) => !remaining.has(id)),
    );
    if (!ready) throw new Error("Task graph contains a cycle");
    ordered.push(ready);
    remaining.delete(ready.id);
  }
  const ancestors = new Map<string, Set<string>>();
  for (const task of ordered) {
    const set = new Set(task.dependencies);
    for (const dependency of task.dependencies)
      for (const ancestor of ancestors.get(dependency)!) set.add(ancestor);
    ancestors.set(task.id, set);
  }
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      const a = ordered[i]!,
        b = ordered[j]!;
      if (
        a.allowedPaths.some((left) =>
          b.allowedPaths.some(
            (right) =>
              delegationPathWithin(left, right) ||
              delegationPathWithin(right, left),
          ),
        ) &&
        !ancestors.get(b.id)!.has(a.id)
      )
        throw new Error(
          `Overlapping allowedPaths require ancestor ordering: ${a.id}, ${b.id}`,
        );
    }
  }
  return { ...plan, tasks: ordered };
}

export const workerReportSchema = z
  .object({
    outcome: z.enum(["completed", "blocked", "failed"]),
    summary: nonempty,
    blockers: strings,
  })
  .strict()
  .superRefine((report, ctx) => {
    if (report.outcome === "completed" && report.blockers.length)
      ctx.addIssue({
        code: "custom",
        message: "Completed report cannot contain blockers",
      });
  });
export type WorkerReport = z.infer<typeof workerReportSchema>;
// Git supplies exact names, not scope expressions. Preserve legal filename
// characters (including brackets and question marks) without normalization.
const changedPathSchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !/[\\\u0000]/.test(path) &&
      path.split("/").every((part) => part && part !== "." && part !== ".."),
    "Invalid repository-relative changed path",
  );
const usageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cost: z.number().nonnegative(),
    requestId: nonempty.optional(),
    estimated: z.boolean().optional(),
  })
  .strict();
export const verifiedHandoffSchema = z
  .object({
    taskId: nonempty,
    department: nonempty,
    dependencies: uniqueStrings,
    report: workerReportSchema,
    inputRevision: nonempty,
    contributionCommit: nonempty.optional(),
    changedPaths: z.array(changedPathSchema),
    evidence: strings,
    usage: usageSchema,
  })
  .strict()
  .superRefine((handoff, ctx) => {
    if (handoff.report.outcome !== "completed")
      ctx.addIssue({
        code: "custom",
        message: "Verified handoff requires completed report",
      });
    if (handoff.changedPaths.length && !handoff.contributionCommit)
      ctx.addIssue({
        code: "custom",
        message: "Changed paths require a contribution commit",
      });
    if (!handoff.changedPaths.length && handoff.contributionCommit)
      ctx.addIssue({
        code: "custom",
        message: "No-op handoffs cannot contribute a commit",
      });
  });
export type VerifiedHandoff = z.infer<typeof verifiedHandoffSchema>;
export const delegationTaskStatusSchema = z.enum([
  "queued",
  "running",
  "accepted",
  "blocked",
  "failed",
  "interrupted",
]);
export type DelegationTaskStatus = z.infer<typeof delegationTaskStatusSchema>;
export const delegationInputSchema = z
  .object({
    prompt: z.string(),
    extra: z.string(),
    context: z.string(),
    criteria: z.array(delegationCriterionSchema),
    design: z.string().optional(),
    dependencyHandoffs: z.array(verifiedHandoffSchema),
  })
  .strict();
export type DelegationInput = z.infer<typeof delegationInputSchema>;
export const delegationTaskRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    runId: nonempty,
    assignment: delegationTaskSchema,
    status: delegationTaskStatusSchema,
    reason: nonempty.optional(),
    workspace: z
      .object({ path: nonempty, branch: nonempty, base: nonempty })
      .strict()
      .optional(),
    inputRevision: nonempty.optional(),
    input: delegationInputSchema.optional(),
    report: workerReportSchema.optional(),
    handoff: verifiedHandoffSchema.optional(),
    acceptedRevision: nonempty.optional(),
    commitIntent: z
      .object({
        tree: nonempty,
        message: nonempty,
        parentRevision: nonempty.optional(),
        commit: nonempty.optional(),
      })
      .strict()
      .optional(),
    usage: usageSchema,
  })
  .strict()
  .superRefine((record, ctx) => {
    const handoff = record.handoff;
    if (record.status === "accepted" && !handoff)
      ctx.addIssue({
        code: "custom",
        message: "Accepted task requires verified handoff",
      });
    if (handoff) {
      if (record.report && !isDeepStrictEqual(record.report, handoff.report))
        ctx.addIssue({
          code: "custom",
          message: "Record and handoff reports differ",
        });
      if (
        handoff.taskId !== record.assignment.id ||
        handoff.department !== record.assignment.department ||
        !isDeepStrictEqual(handoff.dependencies, record.assignment.dependencies)
      )
        ctx.addIssue({
          code: "custom",
          message: "Handoff assignment mismatch",
        });
      if (
        record.inputRevision &&
        handoff.inputRevision !== record.inputRevision
      )
        ctx.addIssue({
          code: "custom",
          message: "Handoff input revision mismatch",
        });
      if (
        handoff.changedPaths.some(
          (path) =>
            path === "." ||
            !record.assignment.allowedPaths.some((scope) =>
              delegationPathWithin(path, scope),
            ),
        )
      )
        ctx.addIssue({
          code: "custom",
          message: "Handoff paths outside assignment scope",
        });
      if (
        record.acceptedRevision &&
        record.acceptedRevision !==
          (handoff.contributionCommit ?? handoff.inputRevision)
      )
        ctx.addIssue({ code: "custom", message: "Accepted revision mismatch" });
    }
    if (record.acceptedRevision && record.status !== "accepted")
      ctx.addIssue({
        code: "custom",
        message: "Only accepted tasks have an accepted revision",
      });
  });
export type DelegationTaskRecord = z.infer<typeof delegationTaskRecordSchema>;

const lifecycle = {
  queued: "task.queued",
  running: "task.started",
  accepted: "task.accepted",
  blocked: "task.blocked",
  failed: "task.failed",
  interrupted: "task.interrupted",
} as const;

/** Run-keyed snapshots make a task checkpoint and its event one SQLite commit. */
export class DelegationTaskStore {
  private readonly key: string;
  constructor(
    readonly journal: Journal,
    readonly sessionId: string,
    readonly runId: string,
    private readonly onEvent?: (event: SessionEvent) => void,
  ) {
    nonempty.parse(runId);
    this.key = `delegation:${JSON.stringify(runId)}`;
  }
  list(): DelegationTaskRecord[] {
    return z
      .array(delegationTaskRecordSchema)
      .parse(this.journal.checkpoint(this.sessionId, this.key) ?? []);
  }
  get(taskId: string): DelegationTaskRecord | undefined {
    return this.list().find((record) => record.assignment.id === taskId);
  }
  save(raw: DelegationTaskRecord): SessionEvent {
    let record = delegationTaskRecordSchema.parse(raw);
    if (record.runId !== this.runId)
      throw new Error("Task record belongs to another run");
    if (record.status === "accepted")
      record = {
        ...record,
        acceptedRevision:
          record.handoff!.contributionCommit ?? record.handoff!.inputRevision,
      };
    const records = this.list();
    const index = records.findIndex(
      (previous) => previous.assignment.id === record.assignment.id,
    );
    const previous = records[index];
    if (previous) {
      if (!isDeepStrictEqual(previous.assignment, record.assignment))
        throw new Error("Task assignment is immutable");
      for (const key of ["input", "inputRevision", "workspace"] as const)
        if (
          previous[key] !== undefined &&
          !isDeepStrictEqual(previous[key], record[key])
        )
          throw new Error(`Task ${key} is frozen`);
      if (
        previous.status === "accepted" &&
        !isDeepStrictEqual(previous, record)
      )
        throw new Error("Accepted task is immutable");
      records[index] = record;
    } else records.push(record);
    const event = this.journal.checkpointAndAppend(
      this.sessionId,
      this.key,
      records,
      lifecycle[record.status],
      { record, taskId: record.assignment.id },
      record.assignment.id,
    );
    this.onEvent?.(event);
    return event;
  }
}

export interface DelegationTaskRow {
  id: string;
  owner: string;
  department: string;
  dependencies: string[];
  status: DelegationTaskStatus | "unknown";
  reason?: string;
  usage: Usage;
  acceptedRevision?: string;
  stage?: string;
  attempt?: number;
  gateOutcome?: string;
  inputRevision?: string;
}
export interface DelegationTaskProjection {
  schemaVersion: 1;
  sessionId: string;
  runId?: string;
  executionVersion: 1 | 2 | 3;
  workflow?: { name: string; revision: number; waitingReason?: string };
  tasks: DelegationTaskRow[];
}
export function delegationTaskProjection(
  journal: Journal,
  sessionId: string,
): DelegationTaskProjection {
  const session = journal.session(sessionId);
  const active = journal.checkpoint<{
    id?: string;
    executionVersion?: 1 | 2 | 3;
    custom?: CustomWorkflowState;
    plan?: {
      tasks?: { id: string; department: string; dependencies: string[] }[];
    };
    graph?: { id: string; department: string; dependencies: string[] }[];
    tasks?: Record<string, { department?: string }>;
  }>(sessionId, "activeRun");
  const executionVersion = active?.executionVersion ?? 1;
  const projection: DelegationTaskProjection = {
    schemaVersion: 1,
    sessionId,
    ...(active?.id ? { runId: active.id } : {}),
    executionVersion,
    tasks: [],
  };
  if (active?.custom && active.id) {
    const custom = active.custom;
    projection.workflow = {
      name: custom.frozen.definition.name,
      revision: custom.frozen.definition.revision,
      waitingReason: custom.waitingReason,
    };
    for (const attempt of custom.attempts) {
      const records = new DelegationTaskStore(
        journal,
        sessionId,
        attempt.runId,
      ).list();
      const stage = custom.plan?.stages.find((s) => s.id === attempt.stage);
      for (const task of stage?.tasks ?? []) {
        const record = records.find((r) => r.assignment.id === task.id);
        const member = attempt.members[task.id];
        projection.tasks.push({
          id: `${attempt.stage}/${task.id}`,
          owner: task.department,
          department: task.department,
          dependencies: task.dependencies,
          status:
            record?.status ??
            (member?.outcome === "passed"
              ? "accepted"
              : member?.outcome === "rejected"
                ? "failed"
                : member?.outcome === "blocked" || attempt.outcome === "blocked"
                  ? "blocked"
                  : member
                    ? "running"
                    : "queued"),
          reason: record?.reason ?? member?.reason ?? attempt.reason,
          usage: record?.usage ??
            member?.usage ?? { inputTokens: 0, outputTokens: 0, cost: 0 },
          acceptedRevision:
            record?.acceptedRevision ??
            (member?.outcome === "passed" ? attempt.inputRevision : undefined),
          stage: attempt.stage,
          attempt: attempt.attempt,
          gateOutcome: member?.outcome,
          inputRevision: record?.inputRevision ?? attempt.inputRevision,
        });
      }
    }
    return projection;
  }
  if (executionVersion === 2 && active?.id) {
    const records = new DelegationTaskStore(
      journal,
      sessionId,
      active.id,
    ).list();
    const accepted = new Set(
      records
        .filter((record) => record.status === "accepted")
        .map((record) => record.assignment.id),
    );
    projection.tasks = records.map((record) => {
      const waiting = record.assignment.dependencies.filter(
        (id) => !accepted.has(id),
      );
      const reason =
        record.reason ??
        (record.status === "queued"
          ? session.status === "paused" ||
            session.status === "cancelled" ||
            session.status === "blocked"
            ? "Admissions paused"
            : waiting.length
              ? `Waiting for dependencies: ${waiting.join(", ")}`
              : undefined
          : undefined);
      return {
        id: record.assignment.id,
        owner: record.assignment.department,
        department: record.assignment.department,
        dependencies: record.assignment.dependencies,
        status: record.status,
        ...(reason ? { reason } : {}),
        usage: record.usage,
        ...(record.acceptedRevision
          ? { acceptedRevision: record.acceptedRevision }
          : {}),
      };
    });
  } else {
    const legacyTasks =
      active?.plan?.tasks ??
      active?.graph ??
      Object.entries(active?.tasks ?? {}).map(([id, task]) => ({
        id,
        department:
          task.department ?? (Object.hasOwn(departments, id) ? id : "unknown"),
        dependencies: [],
      }));
    projection.tasks = legacyTasks.map((task) => ({
      id: task.id,
      owner: task.department,
      department: task.department,
      dependencies: task.dependencies,
      status: "unknown",
      reason: "Legacy task status unrecorded",
      usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
    }));
  }
  return projection;
}
