import { type SessionEvent } from "../../core/src/contracts.js";
import { type DelegationTaskProjection } from "../../core/src/delegation.js";
export function renderTasks(projection: DelegationTaskProjection): string {
  const heading = projection.workflow
    ? `Workflow ${projection.workflow.name} · revision ${projection.workflow.revision}${projection.workflow.waitingReason ? "\nWaiting: " + projection.workflow.waitingReason : ""}\n`
    : "";
  if (!projection.tasks.length)
    return terminalText(heading + "No tasks recorded for the current run.");
  return terminalText(
    heading +
      projection.tasks
        .map((task) =>
          [
            `${task.id} · @${task.owner} · ${task.status}`,
            ...(task.stage
              ? [
                  `  Stage: ${task.stage} · attempt ${task.attempt} · gate ${task.gateOutcome ?? "pending"}`,
                  `  Input revision: ${task.inputRevision ?? "pending"}`,
                ]
              : []),
            `  Dependencies: ${task.dependencies.join(", ") || "none"}`,
            ...(task.reason ? [`  Reason: ${task.reason}`] : []),
            task.status === "unknown"
              ? "  Usage: not recorded"
              : `  Usage: input=${task.usage.inputTokens} output=${task.usage.outputTokens} cost=$${task.usage.cost.toFixed(4)}`,
            `  Accepted revision: ${task.acceptedRevision ?? "not recorded"}`,
          ].join("\n"),
        )
        .join("\n"),
  );
}
export function terminalText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}
export function describe(event: SessionEvent): string | undefined {
  const p = event.payload as any;
  if (event.type === "tasks") return renderTasks(p);
  if (event.type === "workflow.preview") return p.text;
  if (event.type === "workflow.stage" || event.type === "workflow.gate")
    return `${p.stage}${p.participant ? " / @" + p.department : ""} · attempt ${p.attempt} · ${p.outcome} · ${p.revision}${p.waitingReason ? " · " + p.waitingReason : ""}`;
  if (event.type === "workflow.repair")
    return `Repair → ${p.target} · attempt ${p.attempt} · ${p.revision}`;
  if (
    [
      "task.queued",
      "task.started",
      "task.accepted",
      "task.blocked",
      "task.failed",
      "task.interrupted",
    ].includes(event.type) &&
    p.record
  ) {
    const record = p.record;
    return `${record.assignment.id} · @${record.assignment.department} · ${record.status}${record.reason ? " · " + record.reason : ""}${record.acceptedRevision ? " · " + record.acceptedRevision : ""}`;
  }
  if (event.type === "route")
    return `@${p.owner} · ${p.workflow} · ${p.outcome}`;
  if (event.type === "handoff") return `→ @${p.department} (${p.taskId})`;
  if (event.type === "tool.started") return `  @${p.department} · ${p.name}`;
  if (event.type === "check.started") return `  Running ${p.name}`;
  if (event.type === "check.completed") return `  ${p.name}: ${p.status}`;
  if (event.type === "review.completed")
    return `  @${p.department}: ${p.verdict}`;
  if (event.type === "run.completed" || event.type === "prompt.completed")
    return `${p.status}: ${p.summary}${p.workspace ? "\nWorkspace: " + p.workspace : ""}${p.revision ? "\nRevision: " + p.revision : ""}`;
  if (event.type === "workflow.upgraded")
    return `Workflow expanded to ${p.workflow}`;
  if (event.type === "repair.required")
    return `Repair ${p.round}: ${p.blockers.join("; ")}`;
  if (event.type === "snapshot")
    return `Snapshot ${p.id.slice(0, 12)} · ${p.manifest.files.length} files · ${p.manifest.policy.tracked}`;
  return undefined;
}
export function outputEvent(event: SessionEvent, json: boolean) {
  if (json) process.stdout.write(JSON.stringify(event) + "\n");
  else {
    const line = describe(event);
    if (line) process.stdout.write(terminalText(line) + "\n");
  }
}
export function oneEvent(type: string, payload: unknown): SessionEvent {
  return {
    schemaVersion: 1,
    sessionId: "cli",
    sequence: 1,
    type,
    timestamp: new Date().toISOString(),
    payload,
  };
}
