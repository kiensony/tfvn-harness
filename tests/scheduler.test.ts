import { test } from "node:test";
import assert from "node:assert/strict";
import { Journal } from "../packages/core/src/journal.js";
import {
  DelegationTaskStore,
  type DelegationTask,
  type DelegationTaskRecord,
} from "../packages/core/src/delegation.js";
import {
  runDelegationGraph,
  DelegationTaskError,
} from "../packages/core/src/scheduler.js";

const usage = { inputTokens: 0, outputTokens: 0, cost: 0 };
function task(id: string, dependencies: string[] = []): DelegationTask {
  return {
    id,
    department: "dev",
    dependencies,
    instructions: `Implement ${id}`,
    criteria: ["AC1"],
    deliverables: [id],
    verification: ["node --test"],
    allowedPaths: [`src/${id}`],
  };
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const journal = new Journal(":memory:");
  const session = journal.createSession("/repository");
  const store = new DelegationTaskStore(journal, session.id, "run");
  return { journal, session, store };
}
function queued(assignment: DelegationTask): DelegationTaskRecord {
  return {
    schemaVersion: 1,
    runId: "run",
    assignment,
    status: "queued",
    usage,
  };
}
function accepted(record: DelegationTaskRecord): DelegationTaskRecord {
  return {
    ...record,
    status: "accepted",
    handoff: {
      taskId: record.assignment.id,
      department: record.assignment.department,
      dependencies: record.assignment.dependencies,
      report: {
        outcome: "completed",
        summary: `Accepted ${record.assignment.id}`,
        blockers: [],
      },
      inputRevision: record.inputRevision ?? "base",
      changedPaths: [],
      evidence: [],
      usage,
    },
  };
}

test("a completed slot admits its dependent while an independent sibling is still active", async () => {
  const { journal, store } = fixture();
  const tasks = [task("a"), task("b"), task("c", ["a"])];
  const gates = new Map(tasks.map((t) => [t.id, deferred()]));
  const started = new Map(tasks.map((t) => [t.id, deferred()]));
  const order: string[] = [];
  let active = 0,
    peak = 0;
  const execution = runDelegationGraph({
    tasks,
    store,
    concurrency: 2,
    run: async (record) => {
      active++;
      peak = Math.max(peak, active);
      order.push(record.assignment.id);
      started.get(record.assignment.id)!.resolve();
      await gates.get(record.assignment.id)!.promise;
      active--;
      return accepted(record);
    },
  });
  await Promise.all([started.get("a")!.promise, started.get("b")!.promise]);
  gates.get("a")!.resolve();
  await started.get("c")!.promise;
  assert.equal(active, 2);
  assert.equal(store.get("b")!.status, "running");
  assert.deepEqual(order, ["a", "b", "c"]);
  gates.get("b")!.resolve();
  gates.get("c")!.resolve();
  const result = await execution;
  assert.equal(result.status, "accepted");
  assert.equal(peak, 2);
  assert.ok(result.records.every((record) => record.status === "accepted"));
  journal.close();
});

test("ready ties follow supplied plan order and dependency acceptance, not input topology", async () => {
  const { journal, store } = fixture();
  try {
    const order: string[] = [];
    const result = await runDelegationGraph({
      tasks: [
        task("child", ["root"]),
        task("first"),
        task("root"),
        task("last"),
      ],
      store,
      concurrency: 1,
      run: async (record) => {
        order.push(record.assignment.id);
        return accepted(record);
      },
    });
    assert.deepEqual(order, ["first", "root", "child", "last"]);
    assert.equal(result.status, "accepted");
  } finally {
    journal.close();
  }
});

test("failure immediately stops admissions, drains siblings and blocks only descendants", async () => {
  const { journal, store, session } = fixture();
  const sibling = deferred();
  const failurePersisted = deferred();
  const siblingStarted = deferred();
  const tasks = [
    task("a"),
    task("b"),
    task("child", ["a"]),
    task("grandchild", ["child"]),
    task("unrelated"),
  ];
  const calls: string[] = [];
  const execution = runDelegationGraph({
    tasks,
    store,
    concurrency: 2,
    run: async (record) => {
      calls.push(record.assignment.id);
      if (record.assignment.id === "a") {
        await siblingStarted.promise;
        const failed = {
          ...record,
          status: "failed" as const,
          reason: "Build failed",
          report: {
            outcome: "failed" as const,
            summary: "Build failed",
            blockers: ["Compiler error"],
          },
        };
        store.save(failed);
        failurePersisted.resolve();
        return failed;
      }
      siblingStarted.resolve();
      await sibling.promise;
      return accepted(record);
    },
  });
  await failurePersisted.promise;
  assert.equal(store.get("b")!.status, "running");
  assert.deepEqual(calls, ["a", "b"]);
  sibling.resolve();
  const result = await execution;
  assert.equal(result.status, "failed");
  assert.equal(store.get("b")!.status, "accepted");
  assert.equal(store.get("child")!.status, "blocked");
  assert.equal(store.get("grandchild")!.status, "blocked");
  assert.match(store.get("grandchild")!.reason!, /dependenc.*a/i);
  assert.equal(store.get("unrelated")!.status, "queued");
  assert.match(store.get("unrelated")!.reason!, /admission/i);
  assert.ok(
    journal
      .events(session.id)
      .some((event) => event.type === "task.accepted" && event.taskId === "b"),
  );
  const resumedCalls: string[] = [];
  const resumed = await runDelegationGraph({
    tasks,
    store,
    concurrency: 2,
    run: async (record) => {
      resumedCalls.push(record.assignment.id);
      return accepted(record);
    },
  });
  assert.equal(resumed.status, "failed");
  assert.deepEqual(resumedCalls, []);
  assert.equal(
    resumed.records.find((record) => record.assignment.id === "b")!
      .acceptedRevision,
    "base",
  );
  journal.close();
});

test("a blocked worker report remains blocked and cannot unlock dependent tasks", async () => {
  const { journal, store } = fixture();
  try {
    const calls: string[] = [];
    const result = await runDelegationGraph({
      tasks: [task("a"), task("b", ["a"])],
      store,
      concurrency: 2,
      run: async (record) => {
        calls.push(record.assignment.id);
        return {
          ...record,
          status: "blocked",
          reason: "No execute authority",
          report: {
            outcome: "blocked",
            summary: "Cannot verify",
            blockers: ["No execute authority"],
          },
        };
      },
    });
    assert.equal(result.status, "blocked");
    assert.deepEqual(calls, ["a"]);
    assert.equal(store.get("a")!.report!.outcome, "blocked");
    assert.equal(store.get("b")!.status, "blocked");
  } finally {
    journal.close();
  }
});

test("resuming keeps accepted tasks and captured state while stale running becomes interrupted", async () => {
  const { journal, store, session } = fixture();
  try {
    const a = task("a"),
      b = task("b", ["a"]);
    store.save(accepted(queued(a)));
    const captured: DelegationTaskRecord = {
      ...queued(b),
      status: "running",
      workspace: { path: "/worker", branch: "tfvn/b", base: "base" },
      inputRevision: "base",
      input: {
        prompt: "Frozen request",
        extra: "Frozen instructions",
        context: "Frozen context",
        criteria: [{ id: "AC1", text: "Goal" }],
        dependencyHandoffs: [store.get("a")!.handoff!],
      },
      usage: { inputTokens: 4, outputTokens: 5, cost: 0.02 },
    };
    store.save(captured);
    const calls: string[] = [];
    const result = await runDelegationGraph({
      tasks: [a, b],
      store,
      concurrency: 2,
      run: async (record) => {
        calls.push(record.assignment.id);
        assert.deepEqual(record.input, captured.input);
        assert.deepEqual(record.workspace, captured.workspace);
        assert.deepEqual(record.usage, captured.usage);
        assert.equal(record.inputRevision, "base");
        return accepted(record);
      },
    });
    assert.equal(result.status, "accepted");
    assert.deepEqual(calls, ["b"]);
    const events = journal
      .events(session.id)
      .filter((event) => event.taskId === "b");
    assert.deepEqual(
      events.map((event) => event.type),
      ["task.started", "task.interrupted", "task.started", "task.accepted"],
    );
  } finally {
    journal.close();
  }
});

test("classified infrastructure interruption resumes without rerunning an accepted survivor", async () => {
  const { journal, store } = fixture();
  try {
    const tasks = [task("a"), task("b")];
    const first = await runDelegationGraph({
      tasks,
      store,
      concurrency: 2,
      run: async (record) => {
        if (record.assignment.id === "a")
          throw new DelegationTaskError("interrupted", "Provider disconnected");
        return accepted(record);
      },
    });
    assert.equal(first.status, "interrupted");
    assert.equal(store.get("a")!.status, "interrupted");
    assert.equal(store.get("b")!.status, "accepted");
    const calls: string[] = [];
    const resumed = await runDelegationGraph({
      tasks,
      store,
      concurrency: 2,
      run: async (record) => {
        calls.push(record.assignment.id);
        return accepted(record);
      },
    });
    assert.equal(resumed.status, "accepted");
    assert.deepEqual(calls, ["a"]);
  } finally {
    journal.close();
  }
});

test("abort stops admissions and waits for active workers to persist resumable state", async () => {
  const { journal, store } = fixture();
  const abort = new AbortController();
  const entered = deferred(),
    release = deferred();
  let settled = false;
  const calls: string[] = [];
  const execution = runDelegationGraph({
    tasks: [task("a"), task("b")],
    store,
    concurrency: 1,
    signal: abort.signal,
    run: async (record, signal) => {
      calls.push(record.assignment.id);
      assert.equal(signal, abort.signal);
      entered.resolve();
      await release.promise;
      assert.equal(signal!.aborted, true);
      throw new Error("Worker cancelled");
    },
  }).then((result) => {
    settled = true;
    return result;
  });
  await entered.promise;
  abort.abort(new Error("User paused"));
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(store.get("a")!.status, "running");
  release.resolve();
  const result = await execution;
  assert.equal(result.status, "interrupted");
  assert.deepEqual(calls, ["a"]);
  assert.equal(store.get("a")!.status, "interrupted");
  assert.equal(store.get("b")!.status, "queued");
  assert.match(store.get("b")!.reason!, /admission|paused/i);
  const resumedCalls: string[] = [];
  const resumed = await runDelegationGraph({
    tasks: [task("a"), task("b")],
    store,
    concurrency: 1,
    run: async (record) => {
      resumedCalls.push(record.assignment.id);
      return accepted(record);
    },
  });
  assert.equal(resumed.status, "accepted");
  assert.deepEqual(resumedCalls, ["a", "b"]);
  journal.close();
});

test("already aborted graph admits no worker and leaves all tasks resumable", async () => {
  const { journal, store } = fixture();
  try {
    const signal = AbortSignal.abort(new Error("Already paused"));
    let calls = 0;
    const result = await runDelegationGraph({
      tasks: [task("a"), task("b", ["a"])],
      store,
      concurrency: 2,
      signal,
      run: async (record) => {
        calls++;
        return accepted(record);
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.status, "interrupted");
    assert.ok(result.records.every((record) => record.status === "queued"));
  } finally {
    journal.close();
  }
});

test("pause callback prevents the next admission after draining active workers", async () => {
  const { journal, store } = fixture();
  try {
    let paused = false;
    const calls: string[] = [];
    const result = await runDelegationGraph({
      tasks: [task("a"), task("b")],
      store,
      concurrency: 1,
      shouldStopAdmissions: () => paused,
      run: async (record) => {
        calls.push(record.assignment.id);
        paused = true;
        return accepted(record);
      },
    });
    assert.equal(result.status, "interrupted");
    assert.deepEqual(calls, ["a"]);
    assert.equal(store.get("a")!.status, "accepted");
    assert.equal(store.get("b")!.status, "queued");
  } finally {
    journal.close();
  }
});

test("thrown callback errors preserve latest frozen inputs, usage and commit reconciliation metadata", async () => {
  const { journal, store } = fixture();
  try {
    const input = {
      prompt: "Captured",
      extra: "Contract",
      context: "Context",
      criteria: [{ id: "AC1", text: "Goal" }],
      dependencyHandoffs: [],
    };
    const workspace = { path: "/worker", branch: "tfvn/a", base: "base" };
    const commitIntent = {
      tree: "tree",
      message: "Implement a",
      parentRevision: "base",
    };
    const result = await runDelegationGraph({
      tasks: [task("a")],
      store,
      concurrency: 1,
      run: async (record) => {
        store.save({
          ...record,
          input,
          workspace,
          inputRevision: "base",
          commitIntent,
          usage: { inputTokens: 7, outputTokens: 9, cost: 0.03 },
        });
        throw new DelegationTaskError(
          "blocked",
          "Uncertain commit; reconcile before retry",
        );
      },
    });
    assert.equal(result.status, "blocked");
    const final = store.get("a")!;
    assert.deepEqual(final.input, input);
    assert.deepEqual(final.workspace, workspace);
    assert.deepEqual(final.commitIntent, commitIntent);
    assert.deepEqual(final.usage, {
      inputTokens: 7,
      outputTokens: 9,
      cost: 0.03,
    });
    assert.equal(final.inputRevision, "base");
    assert.match(final.reason!, /Uncertain commit/);
  } finally {
    journal.close();
  }
});

test("uncertain mutation remains blocked when global cancellation also occurs", async () => {
  const { journal, store } = fixture();
  try {
    const abort = new AbortController();
    const result = await runDelegationGraph({
      tasks: [task("a")],
      store,
      concurrency: 1,
      signal: abort.signal,
      run: async (record) => {
        store.save({
          ...record,
          status: "blocked",
          reason: "Uncertain tool mutation",
        });
        abort.abort();
        throw new Error("Cancellation while reconciling");
      },
    });
    assert.equal(result.status, "blocked");
    assert.equal(store.get("a")!.reason, "Uncertain tool mutation");
  } finally {
    journal.close();
  }
});

test("generic errors fail and invalid returned records never unlock dependencies", async () => {
  for (const invalid of ["throw", "running", "wrong-id", "invalid-handoff"]) {
    const { journal, store } = fixture();
    try {
      const calls: string[] = [];
      const result = await runDelegationGraph({
        tasks: [task("a"), task("b", ["a"])],
        store,
        concurrency: 1,
        run: async (record) => {
          calls.push(record.assignment.id);
          if (invalid === "throw") throw new Error("Unexpected failure");
          if (invalid === "wrong-id")
            return accepted({ ...record, assignment: task("wrong") });
          if (invalid === "invalid-handoff")
            return { ...record, status: "accepted" };
          return record;
        },
      });
      assert.equal(result.status, "failed", invalid);
      assert.equal(store.get("a")!.status, "failed", invalid);
      assert.deepEqual(calls, ["a"], invalid);
      assert.equal(store.get("wrong"), undefined);
    } finally {
      journal.close();
    }
  }
});

test("invalid graphs and concurrency fail before any lifecycle admission", async () => {
  const { journal, store, session } = fixture();
  try {
    for (const concurrency of [0, -1, 0.5, NaN, Infinity]) {
      await assert.rejects(
        runDelegationGraph({
          tasks: [task("a")],
          store,
          concurrency,
          run: async (record) => accepted(record),
        }),
        /concurrency/i,
      );
    }
    for (const tasks of [
      [task("a"), task("a")],
      [task("a", ["missing"])],
      [task("a", ["b"]), task("b", ["a"])],
    ])
      await assert.rejects(
        runDelegationGraph({
          tasks,
          store,
          concurrency: 1,
          run: async (record) => accepted(record),
        }),
      );
    assert.deepEqual(store.list(), []);
    assert.deepEqual(journal.events(session.id), []);
  } finally {
    journal.close();
  }
});

test("resume rejects changed assignments before starting any worker", async () => {
  const { journal, store } = fixture();
  try {
    store.save(queued(task("a")));
    let calls = 0;
    await assert.rejects(
      runDelegationGraph({
        tasks: [{ ...task("a"), instructions: "Different assignment" }],
        store,
        concurrency: 1,
        run: async (record) => {
          calls++;
          return accepted(record);
        },
      }),
      /assignment/i,
    );
    assert.equal(calls, 0);
    assert.equal(store.get("a")!.assignment.instructions, "Implement a");
  } finally {
    journal.close();
  }
});

test("admission persistence callback errors drain active workers before returning", async () => {
  const journal = new Journal(":memory:");
  const session = journal.createSession("/repository");
  const admissionFailed = deferred(),
    release = deferred();
  const store = new DelegationTaskStore(journal, session.id, "run", (event) => {
    if (event.type === "task.started" && event.taskId === "b") {
      admissionFailed.resolve();
      throw new Error("Lifecycle delivery unavailable");
    }
  });
  let settled = false;
  const calls: string[] = [];
  const execution = runDelegationGraph({
    tasks: [task("a"), task("b"), task("c")],
    store,
    concurrency: 2,
    run: async (record) => {
      calls.push(record.assignment.id);
      await release.promise;
      return accepted(record);
    },
  });
  void execution.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    await admissionFailed.promise;
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(store.get("a")!.status, "running");
    release.resolve();
    const result = await execution;
    assert.equal(result.status, "blocked");
    assert.deepEqual(calls, ["a"]);
    assert.equal(store.get("a")!.status, "accepted");
    assert.equal(store.get("b")!.status, "interrupted");
    assert.equal(store.get("c")!.status, "queued");
    assert.match(result.reason!, /Lifecycle delivery unavailable/);
  } finally {
    release.resolve();
    await execution.catch(() => undefined);
    journal.close();
  }
});

test("admission pause callback errors drain the worker that is already running", async () => {
  const { journal, store } = fixture();
  const entered = deferred(),
    release = deferred();
  let running = false,
    settled = false;
  const calls: string[] = [];
  const execution = runDelegationGraph({
    tasks: [task("a"), task("b")],
    store,
    concurrency: 2,
    shouldStopAdmissions: () => {
      if (running) throw new Error("Pause state unavailable");
      return false;
    },
    run: async (record) => {
      calls.push(record.assignment.id);
      running = true;
      entered.resolve();
      await release.promise;
      return accepted(record);
    },
  });
  void execution.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    await entered.promise;
    await Promise.resolve();
    assert.equal(settled, false);
    release.resolve();
    const result = await execution;
    assert.equal(result.status, "blocked");
    assert.deepEqual(calls, ["a"]);
    assert.equal(store.get("a")!.status, "accepted");
    assert.equal(store.get("b")!.status, "queued");
  } finally {
    release.resolve();
    await execution.catch(() => undefined);
    journal.close();
  }
});
