import { isDeepStrictEqual } from "node:util";
import {
  DelegationTaskStore,
  delegationTaskSchema,
  type DelegationTask,
  type DelegationTaskRecord,
} from "./delegation.js";

type StopStatus = "blocked" | "failed" | "interrupted";

/** Workers classify interruptions and uncertain mutations without discarding captured state. */
export class DelegationTaskError extends Error {
  constructor(
    readonly status: StopStatus,
    readonly reason: string,
  ) {
    super(reason);
    this.name = "DelegationTaskError";
  }
}

export interface RunDelegationGraphOptions {
  tasks: DelegationTask[];
  store: DelegationTaskStore;
  concurrency: number;
  run: (
    record: DelegationTaskRecord,
    signal?: AbortSignal,
  ) => Promise<DelegationTaskRecord>;
  signal?: AbortSignal;
  shouldStopAdmissions?: () => boolean;
}

export interface DelegationGraphResult {
  status: "accepted" | StopStatus;
  records: DelegationTaskRecord[];
  reason?: string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

/** Continuous admissions; every settled worker frees a slot independently. */
export async function runDelegationGraph(
  options: RunDelegationGraphOptions,
): Promise<DelegationGraphResult> {
  const { store, concurrency, signal, run } = options;
  if (
    !Number.isFinite(concurrency) ||
    !Number.isInteger(concurrency) ||
    concurrency < 1
  )
    throw new Error("Invalid concurrency: expected a finite positive integer");
  const tasks = options.tasks.map((task) => delegationTaskSchema.parse(task));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error("Duplicate task ID");
  for (const task of tasks)
    for (const dependency of task.dependencies)
      if (!byId.has(dependency))
        throw new Error(`Unknown dependency: ${dependency}`);
  const ancestors = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const visit = (id: string): Set<string> => {
    if (visiting.has(id)) throw new Error("Task graph contains a cycle");
    const cached = ancestors.get(id);
    if (cached) return cached;
    visiting.add(id);
    const result = new Set<string>();
    for (const dependency of byId.get(id)!.dependencies) {
      result.add(dependency);
      for (const ancestor of visit(dependency)) result.add(ancestor);
    }
    visiting.delete(id);
    ancestors.set(id, result);
    return result;
  };
  for (const task of tasks) visit(task.id);
  // Check the entire resumed assignment before creating or admitting any records.
  for (const task of tasks) {
    const previous = store.get(task.id);
    if (previous && !isDeepStrictEqual(previous.assignment, task))
      throw new Error(`Task assignment changed: ${task.id}`);
  }
  for (const assignment of tasks) {
    const previous = store.get(assignment.id);
    if (!previous)
      store.save({
        schemaVersion: 1,
        runId: store.runId,
        assignment,
        status: "queued",
        usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
      });
    else if (previous.status === "running")
      store.save({
        ...previous,
        status: "interrupted",
        reason: "Previous scheduler stopped while task was running",
      });
  }

  let stop: { status: StopStatus; reason: string } | undefined;
  const priority = { interrupted: 1, blocked: 2, failed: 3 };
  const stopAdmissions = (status: StopStatus, reason: string) => {
    if (!stop || priority[status] > priority[stop.status])
      stop = { status, reason };
  };
  const records = () => tasks.map((task) => store.get(task.id)!);
  const observeTerminal = () => {
    for (const record of records())
      if (record.status === "blocked" || record.status === "failed")
        stopAdmissions(
          record.status,
          record.reason ??
            record.report?.summary ??
            `Task ${record.assignment.id} ${record.status}`,
        );
  };
  const observePause = () => {
    if (stop) return;
    if (signal?.aborted)
      stopAdmissions(
        "interrupted",
        `Admissions paused: ${message(signal.reason ?? "cancelled")}`,
      );
    else if (options.shouldStopAdmissions?.())
      stopAdmissions("interrupted", "Admissions paused");
  };
  observeTerminal();
  observePause();

  const active = new Map<string, Promise<string>>();
  const execute = async (admitted: DelegationTaskRecord): Promise<string> => {
    const id = admitted.assignment.id;
    try {
      const returned = await run(admitted, signal);
      if (returned.runId !== store.runId || returned.assignment.id !== id)
        throw new Error("Worker returned a record for a different task or run");
      if (
        !["accepted", "blocked", "failed", "interrupted"].includes(
          returned.status,
        )
      )
        throw new Error("Worker did not return a final task status");
      const current = store.get(id)!;
      // A callback may publish the final record itself before resolving.
      if (current.status !== "accepted")
        store.save({ ...current, ...returned });
      const final = store.get(id)!;
      if (final.status !== "accepted")
        stopAdmissions(
          final.status as StopStatus,
          final.reason ?? final.report?.summary ?? `Task ${id} ${final.status}`,
        );
    } catch (error) {
      // Never replace frozen inputs, workspace, usage, or commit intent with the admission copy.
      const current = store.get(id)!;
      if (current.status === "accepted") return id;
      if (
        current.status === "blocked" ||
        current.status === "failed" ||
        current.status === "interrupted"
      )
        stopAdmissions(current.status, current.reason ?? message(error));
      else {
        const status =
          error instanceof DelegationTaskError
            ? error.status
            : signal?.aborted
              ? "interrupted"
              : "failed";
        const reason = message(error);
        store.save({ ...current, status, reason });
        stopAdmissions(status, reason);
      }
    }
    return id;
  };

  let admitting: string | undefined;
  try {
    while (true) {
      observeTerminal();
      observePause();
      if (!stop) {
        const snapshot = new Map(
          records().map((record) => [record.assignment.id, record]),
        );
        for (const task of tasks) {
          if (active.size >= concurrency) break;
          // A callback can synchronously change admission state while entering its worker.
          observeTerminal();
          observePause();
          if (stop) break;
          const current = snapshot.get(task.id)!;
          if (
            active.has(task.id) ||
            !["queued", "interrupted"].includes(current.status) ||
            !task.dependencies.every(
              (id) => snapshot.get(id)!.status === "accepted",
            )
          )
            continue;
          const { reason: _previousReason, ...captured } = store.get(task.id)!;
          const admitted = { ...captured, status: "running" as const };
          admitting = task.id;
          store.save(admitted);
          // Catch even persistence failures so every other active worker is still drained.
          active.set(
            task.id,
            execute(admitted).catch((error) => {
              stopAdmissions(
                "blocked",
                `Unable to persist task outcome: ${message(error)}`,
              );
              return task.id;
            }),
          );
          admitting = undefined;
        }
      }
      if (!active.size) break;
      const finished = await Promise.race(active.values());
      active.delete(finished);
    }
  } catch (error) {
    stopAdmissions(
      "blocked",
      `Admissions stopped by infrastructure failure: ${message(error)}`,
    );
    // Admission/checkpoint/event callbacks can fail after workers have started.
    // The controller must retain its lease until those workers finish publishing outcomes.
    await Promise.allSettled(active.values());
    active.clear();
    if (admitting) {
      const current = store.get(admitting);
      if (current?.status === "running")
        store.save({
          ...current,
          status: "interrupted",
          reason: `Admission interrupted before worker started: ${message(error)}`,
        });
    }
  }

  observeTerminal();
  observePause();
  if (!stop && records().some((record) => record.status !== "accepted"))
    stopAdmissions("interrupted", "Admissions paused with unfinished tasks");
  if (stop) {
    const terminals = records().filter(
      (record) => record.status === "failed" || record.status === "blocked",
    );
    for (const current of records()) {
      if (current.status !== "queued") continue;
      const dependencies = terminals
        .filter((record) =>
          ancestors.get(current.assignment.id)!.has(record.assignment.id),
        )
        .map((record) => record.assignment.id);
      const next: DelegationTaskRecord = dependencies.length
        ? {
            ...current,
            status: "blocked",
            reason: `Dependency failed or blocked: ${dependencies.join(", ")}`,
          }
        : { ...current, reason: `Admissions stopped: ${stop.reason}` };
      if (!isDeepStrictEqual(current, next)) store.save(next);
    }
  }
  return {
    status: stop?.status ?? "accepted",
    records: records(),
    ...(stop ? { reason: stop.reason } : {}),
  };
}
