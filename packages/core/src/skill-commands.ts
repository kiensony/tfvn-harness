import { parseArgs } from "node:util";
import { isAbsolute, resolve } from "node:path";
import type { DepartmentSpec } from "./contracts.js";
import { WorkflowLibrary } from "./workflow-library.js";
import { skillName } from "./skills.js";

export function skillArguments(text: string): string[] {
  const tokens: string[] = [];
  let token = "",
    quote = "",
    started = false;
  for (const char of text.trim()) {
    if (quote) {
      if (char === quote) quote = "";
      else token += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(token);
      token = "";
      started = false;
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) throw new Error("Unclosed quote in skill command");
  if (started) tokens.push(token);
  return tokens;
}

export async function executeSkillCommand(
  library: WorkflowLibrary,
  base: Record<string, DepartmentSpec>,
  argv: string[],
  repository: string,
  signal?: AbortSignal,
) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      git: { type: "boolean" },
      path: { type: "string" },
      ref: { type: "string" },
    },
  });
  const [action, ...args] = positionals;
  const usage =
    "Use skill add <path|https-url> [--git] [--path subdirectory] [--ref branch-or-tag], list, show <name> [revision], assign <department> <skills...>, or unassign <department> <skills...>";
  if (action !== "add" && Object.keys(values).length)
    throw new Error("Import options apply only to skill add");
  let payload: Record<string, unknown>, text: string;
  if (action === "add" && args.length === 1) {
    const source =
      /^https:\/\//i.test(args[0]!) ||
      (values.git && /^[a-z]+:/i.test(args[0]!))
        ? args[0]!
        : isAbsolute(args[0]!)
          ? args[0]!
          : resolve(repository, args[0]!);
    const skill = await library.addSkill(source, { ...values, signal });
    payload = { skill };
    text = `Added skill ${skill.name} revision ${skill.revision}. Assign it with /skill assign <department> ${skill.name}.`;
  } else if (action === "list" && args.length === 0) {
    const skills = await library.listSkills();
    payload = { skills };
    text =
      skills
        .map(
          (skill) =>
            `${skill.name} · ${skill.source.kind === "builtin" ? "built-in · " : ""}revision ${skill.revision} · ${skill.description}`,
        )
        .join("\n") || "No saved skills.";
  } else if (action === "show" && (args.length === 1 || args.length === 2)) {
    const revision = args[1] === undefined ? undefined : Number(args[1]);
    if (
      revision !== undefined &&
      (!Number.isSafeInteger(revision) || revision < 1)
    )
      throw new Error("Skill revision must be a positive integer");
    const skill = await library.loadSkill(args[0]!, revision);
    payload = { skill };
    text = `${skill.name} · revision ${skill.revision}\n${skill.description}\n\n${skill.instructions}\n\nFiles: ${Object.keys(skill.files).join(", ")}`;
  } else if (
    (action === "assign" || action === "unassign") &&
    args.length >= 2
  ) {
    const assignment = await library.assignSkills(
      args[0]!.replace(/^@/, ""),
      args.slice(1),
      base,
      action === "unassign",
    );
    payload = assignment;
    text = `@${assignment.department} skills: ${assignment.skills.map((ref) => `${ref.name}#${ref.revision}`).join(", ") || "none"}. Applies to new runs.`;
  } else throw new Error(usage);
  return { action, payload, text };
}

export function departmentSkillSummary(profile: DepartmentSpec): string {
  return profile.skills?.length
    ? ` · skills: ${profile.skills.map((ref) => (typeof ref === "string" ? skillName(ref) : `${ref.name}#${ref.revision}`)).join(", ")}`
    : "";
}
