import { stringify } from "yaml";
import { skillDefinitionSchema, type SkillDefinition } from "./skills.js";

// Published revisions are immutable. Append a revision when changing guidance.
const definitions = [
  {
    name: "task-planning",
    description:
      "Turn a change request into verifiable tasks and dependency handoffs.",
    steps: [
      "Trace the user's requested outcome to an existing entry point. Identify the observable behavior that must change and the behavior callers still rely on.",
      "Give each task an owner, allowed paths, and an acceptance check. Link tasks only when one needs a concrete output from another. Assign overlapping edits to a single owner where practical.",
      "For each dependency, name the interface, artifact, or decision the next worker needs. Surface unresolved choices that would change the plan.",
    ],
  },
  {
    name: "evidence-synthesis",
    description:
      "Answer a research question or coordinate a handoff using traceable evidence.",
    steps: [
      "State the question the next person needs answered. Locate the relevant repository code, check output, or approved primary source and record its path, revision, or link.",
      "For each material claim, distinguish what the source shows from what you infer. If sources disagree, check their versions and scope.",
      "Hand off the conclusion, the evidence that supports it, and the smallest check that would resolve any remaining uncertainty.",
    ],
  },
  {
    name: "architecture-decisions",
    description:
      "Evaluate an interface, persistence, or migration decision across its callers.",
    steps: [
      "Trace one real request across the affected boundary. Inventory callers, stored data, and contracts used by an older client or an interrupted run.",
      "Compare feasible designs against the constraints that matter for this change. Walk through one failure or retry and identify who owns recovery.",
      "Record the selected contract, the compatibility and rollout steps, and an observable check that would detect a broken assumption.",
    ],
  },
  {
    name: "accessible-ui",
    description:
      "Design or assess an interaction for keyboard access, focus, and clear feedback.",
    steps: [
      "Follow one user task from entry to completion and identify every interactive control. Include empty, loading, error, and success states where they occur.",
      "Walk the task using keyboard navigation. Check the visible focus position, accessible names, and where focus goes after a dialog closes or an error appears.",
      "Describe the affected state and the expected interaction. Record which checks were exercised and which need a browser, terminal, or assistive technology.",
    ],
  },
  {
    name: "feature-implementation",
    description:
      "Implement a planned feature through the entry points its callers actually use.",
    steps: [
      "Trace the closest existing behavior from its public entry point to its stored state or output. Match its conventions and identify the callers and data formats the acceptance criteria cover.",
      "Implement the smallest complete path through the affected layers. Define what happens for empty input, an interrupted operation, or older data when those cases apply.",
      "Exercise the new behavior through the public entry point and check an existing caller. Hand off the changed paths, verification evidence, and any acceptance criterion still open.",
    ],
  },
  {
    name: "debugging",
    description:
      "Diagnose a software defect by tracing a failing input to its first incorrect result.",
    steps: [
      "Capture the input, expected behavior, and observed result through the user's normal entry point. Compare a nearby working case and isolate what differs.",
      "Trace the data across the relevant boundaries. Choose a small observation or test that distinguishes the leading explanations. Record the first place the value or state diverges.",
      "When assigned implementation, correct the responsible behavior and rerun both cases. Report the cause, the verification result, and any remaining uncertainty.",
    ],
  },
  {
    name: "regression-testing",
    description:
      "Build or assess a regression check for an observable behavior change.",
    steps: [
      "Translate the acceptance criterion into inputs and expected observable outputs. Include a nearby boundary case that should keep working.",
      "Use the project's existing test runner and a public entry point when available. For a bug fix, check that the old revision fails for the intended reason and the candidate passes the same assertion.",
      "Record the revision, command, and result. Distinguish a product failure from a missing dependency or unavailable test environment.",
    ],
  },
  {
    name: "code-review",
    description:
      "Review a candidate revision for correctness and compatibility regressions.",
    steps: [
      "Walk each changed behavior from a real caller through the affected code. Pay attention to existing data, partial failures, retries, and return values consumed elsewhere.",
      "For each finding, identify a concrete input or state, the incorrect outcome, and the relevant path and line. Check whether the tests exercise that case.",
      "Prioritize findings by user impact. Tie approvals and remaining verification gaps to the exact candidate revision.",
    ],
  },
  {
    name: "security-review",
    description:
      "Review a change defensively for authorization, secret handling, and data exposure.",
    steps: [
      "Identify the actor, the data they can supply, and the resource the changed code reads or modifies. Trace where the code verifies identity, ownership, and scope.",
      "Inspect normal error handling, logging, and persistence for unintended disclosure. Use synthetic values when describing sensitive data.",
      "Cite the relevant source and the expected protection. Recommend a narrowly scoped fix and a regression assertion that confirms rejected actions leave state unchanged.",
    ],
  },
  {
    name: "release-readiness",
    description:
      "Check whether a candidate can be built, configured, and rolled back in its target environment.",
    steps: [
      "Start from the documented build entry point. Identify the lockfile, runtime version, image or artifact, and configuration a clean environment needs.",
      "Trace the candidate through CI and the relevant smoke check. Separate verified results from prerequisites that were unavailable.",
      "Describe how an operator can detect a failed rollout and restore a compatible version, including any data migration constraints.",
    ],
  },
  {
    name: "technical-writing",
    description:
      "Document a user workflow with accurate prerequisites, commands, and expected results.",
    steps: [
      "Choose the reader and the task they need to complete. Follow the actual CLI, API, or configuration parser to confirm the current names and defaults.",
      "Write the shortest complete example from a known starting state. Show how to recognize success and how to recover from the most likely error.",
      "Check examples against the target revision with disposable inputs where possible. Identify examples that require credentials or services unavailable during verification.",
    ],
  },
];

export const starterSkills = new Map<string, SkillDefinition[]>();
for (const { name, description, steps } of definitions) {
  const revisions = starterSkills.get(name) ?? [];
  const instructions = steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
  const frontmatter = stringify({ name, description });
  const skill = skillDefinitionSchema.parse({
    schemaVersion: 1,
    name,
    description,
    revision: revisions.length + 1,
    instructions,
    files: { "SKILL.md": `---\n${frontmatter}---\n\n${instructions}\n` },
    source: { kind: "builtin", location: "tfvn" },
  });
  revisions.push(skill);
  starterSkills.set(name, revisions);
}
