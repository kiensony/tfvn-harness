import { departments } from "../../packages/core/src/departments.js";
import { type WorkflowDefinition } from "../../packages/core/src/workflow-library.js";
export function workflowDraft(): Omit<WorkflowDefinition, "revision"> {
  return {
    schemaVersion: 1 as const,
    name: "release",
    stages: [
      {
        id: "develop",
        kind: "work",
        instructions: "Implement the request",
        participants: [
          {
            id: "dev",
            department: { id: "dev" },
            instructions: "Implement and test",
          },
        ],
        onFailure: { action: "pause" },
      },
      {
        id: "validate",
        kind: "validation",
        instructions: "Both must pass",
        participants: [
          {
            id: "tests",
            department: { id: "test" },
            instructions: "Verify configured checks",
            validation: { kind: "tests", checks: ["$project"] },
          },
          {
            id: "audit",
            department: { id: "security_auditor" },
            instructions: "Assess correctness",
            validation: { kind: "review" },
          },
        ],
        onFailure: { action: "repair", stage: "develop", retries: 2 },
      },
    ],
    finalVerification: { onFailure: { action: "pause" } },
  };
}
export function auditor() {
  return {
    ...structuredClone(departments.review!),
    id: "security_auditor",
    instructions: "Inspect and cite evidence",
  };
}
