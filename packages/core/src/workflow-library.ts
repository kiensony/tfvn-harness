import { mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  modelSchema,
  capabilitySchema,
  type DepartmentSpec,
} from "./contracts.js";
import {
  importSkill,
  skillDefinitionSchema,
  skillReferenceSchema,
  skillName,
  type SkillDefinition,
  type SkillImportOptions,
  type SkillReference,
} from "./skills.js";
import { starterSkills } from "./starter-skills.js";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const text = z.string().trim().min(1);
export const failureRouteSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pause") }).strict(),
  z
    .object({
      action: z.literal("repair"),
      stage: id,
      retries: z.number().int().min(0).max(20).default(2),
    })
    .strict(),
]);
export const workflowParticipantSchema = z
  .object({
    id,
    department: z
      .object({ id, revision: z.number().int().positive().optional() })
      .strict(),
    instructions: text,
    validation: z
      .discriminatedUnion("kind", [
        z
          .object({ kind: z.literal("tests"), checks: z.array(text).min(1) })
          .strict(),
        z.object({ kind: z.literal("review") }).strict(),
      ])
      .optional(),
  })
  .strict();
export const workflowDraftSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: id,
    stages: z
      .array(
        z
          .object({
            id,
            kind: z.enum(["work", "validation"]),
            instructions: text,
            participants: z.array(workflowParticipantSchema).min(1).max(24),
            onFailure: failureRouteSchema,
          })
          .strict(),
      )
      .min(1)
      .max(24),
    finalVerification: z.object({ onFailure: failureRouteSchema }).strict(),
  })
  .strict();
export const workflowDefinitionSchema = workflowDraftSchema.extend({
  revision: z.number().int().positive(),
});
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;
export type WorkflowStage = WorkflowDefinition["stages"][number];
export type FailureRoute = z.infer<typeof failureRouteSchema>;
export const personalDepartmentSchema = z
  .object({
    schemaVersion: z.literal(1),
    id,
    version: text,
    model: modelSchema,
    instructions: text,
    capabilities: z.array(capabilitySchema),
    tools: z.array(text),
    scope: z.enum(["read", "write"]),
    outputContract: text,
    skills: z.array(skillReferenceSchema).max(16).optional(),
  })
  .strict();
export const workflowProposalSchema = z
  .object({
    workflow: workflowDraftSchema,
    departments: z.array(personalDepartmentSchema),
    unresolved: z.array(text),
  })
  .strict();
export type WorkflowProposal = z.infer<typeof workflowProposalSchema>;
export interface FrozenWorkflow {
  definition: WorkflowDefinition;
  /** Only personal profiles referenced by this revision. */
  departments: Record<string, DepartmentSpec>;
}
const catalogSchema = z
  .object({
    schemaVersion: z.literal(1),
    workflows: z.record(id, z.array(workflowDefinitionSchema)),
    departments: z.record(id, z.array(personalDepartmentSchema)),
    skills: z.record(id, z.array(skillDefinitionSchema)).default({}),
    skillAssignments: z
      .record(id, z.array(skillReferenceSchema).max(16))
      .default({}),
  })
  .strict();
type Catalog = z.infer<typeof catalogSchema>;
export const builtinToolNames = [
  "files",
  "read",
  "search",
  "write",
  "patch",
  "remove",
  "shell",
  "git_diff",
  "skill_read",
];
export const defaultLibraryPath = () =>
  join(homedir(), ".config", "tfvn", "library");

export function validateWorkflow(
  raw: unknown,
  registry: Record<string, DepartmentSpec>,
): WorkflowDefinition {
  const definition = workflowDefinitionSchema.parse(raw);
  const seen = new Set<string>();
  for (const [index, stage] of definition.stages.entries()) {
    if (seen.has(stage.id)) throw new Error(`Duplicate stage: ${stage.id}`);
    seen.add(stage.id);
    const participants = new Set<string>();
    for (const participant of stage.participants) {
      if (participants.has(participant.id))
        throw new Error(`Duplicate participant: ${participant.id}`);
      participants.add(participant.id);
      if (!Object.hasOwn(registry, participant.department.id))
        throw new Error(`Unknown department: ${participant.department.id}`);
      if ((stage.kind === "validation") !== !!participant.validation)
        throw new Error(
          `Validation requirements disagree with stage ${stage.id}`,
        );
    }
    validateRepair(stage.onFailure, index);
  }
  validateRepair(
    definition.finalVerification.onFailure,
    definition.stages.length,
  );
  return definition;
  function validateRepair(route: FailureRoute, index: number) {
    if (route.action !== "repair") return;
    const target = definition.stages.findIndex((s) => s.id === route.stage);
    if (
      target < 0 ||
      target > index ||
      definition.stages[target]!.kind !== "work" ||
      !definition.stages[target]!.participants.some(
        (p) => registry[p.department.id]?.scope === "write",
      )
    )
      throw new Error(
        `Invalid repair target: ${route.stage}; expected an earlier work stage`,
      );
  }
}

/** One atomic catalog replacement publishes a workflow and all its department revisions together. */
export class WorkflowLibrary {
  constructor(
    readonly root = defaultLibraryPath(),
    readonly tools = [...builtinToolNames, "http_get"],
  ) {}
  private async read(): Promise<Catalog> {
    try {
      return catalogSchema.parse(
        JSON.parse(await readFile(join(this.root, "catalog.json"), "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return {
          schemaVersion: 1,
          workflows: {},
          departments: {},
          skills: {},
          skillAssignments: {},
        };
      throw error;
    }
  }
  private skill(catalog: Catalog, ref: SkillReference): SkillDefinition {
    const name = skillName(ref);
    const revisions = Object.hasOwn(catalog.skills, name)
      ? catalog.skills[name]
      : starterSkills.get(name);
    const skill =
      typeof ref === "string"
        ? revisions?.at(-1)
        : revisions?.find((s) => s.revision === ref.revision);
    if (!skill)
      throw new Error(
        `Unknown skill: ${name}${typeof ref === "string" ? "" : ` revision ${ref.revision}`}`,
      );
    return skill.source.kind === "builtin" ? structuredClone(skill) : skill;
  }
  private pinSkills(
    catalog: Catalog,
    refs: SkillReference[],
  ): { name: string; revision: number }[] {
    if (refs.length > 16)
      throw new Error("A department can have at most 16 skills");
    const names = new Set<string>();
    return refs.map((ref) => {
      const skill = this.skill(catalog, skillReferenceSchema.parse(ref));
      if (names.has(skill.name))
        throw new Error(`Duplicate skill: ${skill.name}`);
      names.add(skill.name);
      return { name: skill.name, revision: skill.revision };
    });
  }
  async addSkill(source: string, options: SkillImportOptions = {}) {
    const imported = await importSkill(source, options);
    return this.update((catalog) => {
      if (!Object.hasOwn(catalog.skills, imported.name))
        catalog.skills[imported.name] = [
          ...(starterSkills.get(imported.name) ?? []),
        ];
      const revisions = catalog.skills[imported.name]!;
      const skill = { ...imported, revision: revisions.length + 1 };
      revisions.push(skill);
      return skill;
    });
  }
  async listSkills() {
    const catalog = await this.read();
    return Object.values({
      ...Object.fromEntries(starterSkills),
      ...catalog.skills,
    })
      .flatMap((revisions) => {
        const skill = revisions.at(-1);
        return skill
          ? [
              {
                name: skill.name,
                revision: skill.revision,
                description: skill.description,
                source: { ...skill.source },
              },
            ]
          : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  async loadSkill(name: string, revision?: number) {
    return this.skill(
      await this.read(),
      skillReferenceSchema.parse(revision ? { name, revision } : name),
    );
  }
  async resolveSkills(profile: DepartmentSpec): Promise<SkillDefinition[]> {
    if (!profile.skills?.length) return [];
    const catalog = await this.read();
    return this.pinSkills(catalog, profile.skills).map((ref) =>
      this.skill(catalog, ref),
    );
  }
  async assignSkills(
    department: string,
    names: string[],
    base: Record<string, DepartmentSpec>,
    remove = false,
  ) {
    id.parse(department);
    if (!names.length) throw new Error("At least one skill name is required");
    names.forEach((name) => id.parse(name));
    return this.update((catalog) => {
      const personal = Object.hasOwn(catalog.departments, department)
        ? catalog.departments[department]?.at(-1)
        : undefined;
      if (personal && Object.hasOwn(base, department))
        throw new Error(`Personal department collision: ${department}`);
      const profile =
        personal ??
        (Object.hasOwn(base, department) ? base[department] : undefined);
      if (!profile) throw new Error(`Unknown department: ${department}`);
      const current = personal
        ? (personal.skills ?? [])
        : (catalog.skillAssignments[department] ?? profile.skills ?? []);
      const retained = current.filter((ref) => !names.includes(skillName(ref)));
      const skills = this.pinSkills(
        catalog,
        remove ? retained : [...retained, ...new Set(names)],
      );
      if (personal) {
        const revisions = catalog.departments[department]!;
        revisions.push({
          ...personal,
          version: String(revisions.length + 1),
          skills,
        });
      } else catalog.skillAssignments[department] = skills;
      return { department, skills };
    });
  }
  async list() {
    const catalog = await this.read();
    return Object.values(catalog.workflows)
      .flatMap((revisions) => revisions.at(-1) ?? [])
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  async registry(base: Record<string, DepartmentSpec>) {
    const catalog = await this.read();
    const registry = structuredClone(base);
    for (const [name, revisions] of Object.entries(catalog.departments)) {
      if (Object.hasOwn(base, name))
        throw new Error(`Personal department collision: ${name}`);
      const profile = revisions.at(-1);
      if (profile) registry[name] = profile;
    }
    for (const [name, skills] of Object.entries(catalog.skillAssignments))
      if (Object.hasOwn(registry, name)) registry[name]!.skills = skills;
    return registry;
  }
  private frozen(
    catalog: Catalog,
    definition: WorkflowDefinition,
    base: Record<string, DepartmentSpec>,
  ): FrozenWorkflow {
    const pinned: Record<string, DepartmentSpec> = {};
    for (const stage of definition.stages)
      for (const participant of stage.participants) {
        const ref = participant.department;
        const revisions = catalog.departments[ref.id];
        if (revisions?.length) {
          if (Object.hasOwn(base, ref.id))
            throw new Error(`Personal department collision: ${ref.id}`);
          if (!ref.revision || !revisions[ref.revision - 1])
            throw new Error(`Missing pinned department revision: ${ref.id}`);
          const profile = revisions[ref.revision - 1]!;
          if (pinned[ref.id] && pinned[ref.id]!.version !== profile.version)
            throw new Error(`Conflicting department revisions: ${ref.id}`);
          pinned[ref.id] = profile;
        } else if (ref.revision)
          throw new Error(`Unknown personal department revision: ${ref.id}`);
      }
    return {
      definition: validateWorkflow(definition, { ...base, ...pinned }),
      departments: pinned,
    };
  }
  async load(
    name: string,
    base: Record<string, DepartmentSpec>,
    revision?: number,
  ): Promise<FrozenWorkflow> {
    id.parse(name);
    const catalog = await this.read();
    const revisions = catalog.workflows[name];
    const definition =
      revision === undefined
        ? revisions?.at(-1)
        : revisions?.find((d) => d.revision === revision);
    if (!definition)
      throw new Error(
        `Unknown workflow: ${name}${revision ? ` revision ${revision}` : ""}`,
      );
    return this.frozen(catalog, definition, base);
  }
  async save(
    raw: unknown,
    base: Record<string, DepartmentSpec>,
  ): Promise<FrozenWorkflow> {
    const proposal = workflowProposalSchema.parse(raw);
    if (proposal.unresolved.length)
      throw new Error(`Unresolved choices: ${proposal.unresolved.join("; ")}`);
    return this.update((catalog) => {
      const proposed = new Set<string>();
      for (const profile of proposal.departments) {
        if (Object.hasOwn(base, profile.id) || proposed.has(profile.id))
          throw new Error(`Department collision: ${profile.id}`);
        proposed.add(profile.id);
        if (profile.capabilities.some((c) => c === "publish" || c === "upload"))
          throw new Error("Departments cannot publish or upload directly");
        if (profile.scope === "read" && profile.capabilities.includes("edit"))
          throw new Error(
            "Read-only departments cannot declare edit capability",
          );
        for (const tool of profile.tools)
          if (!this.tools.includes(tool))
            throw new Error(`Unavailable tool: ${tool}`);
        const revisions = (catalog.departments[profile.id] ??= []);
        revisions.push({
          ...profile,
          version: String(revisions.length + 1),
          ...(profile.skills
            ? { skills: this.pinSkills(catalog, profile.skills) }
            : {}),
        });
      }
      const revisions = (catalog.workflows[proposal.workflow.name] ??= []);
      const definition: WorkflowDefinition = {
        ...proposal.workflow,
        revision: revisions.length + 1,
      };
      for (const stage of definition.stages)
        for (const participant of stage.participants) {
          const personal = catalog.departments[participant.department.id];
          if (
            personal?.length &&
            (proposed.has(participant.department.id) ||
              !participant.department.revision)
          )
            participant.department.revision = personal.length;
        }
      const frozen = this.frozen(catalog, definition, base);
      revisions.push(frozen.definition);
      return frozen;
    });
  }
  private async update<T>(change: (catalog: Catalog) => T): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = join(this.root, ".save-lock");
    try {
      await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
    } catch {
      throw new Error(
        "Library save is locked; finish or reconcile the previous save",
      );
    }
    const temporary = join(this.root, `.catalog-${randomUUID()}.json`);
    try {
      const catalog = await this.read();
      const result = change(catalog);
      await writeFile(temporary, JSON.stringify(catalog, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporary, join(this.root, "catalog.json"));
      return result;
    } finally {
      await unlink(temporary).catch(() => {});
      await unlink(lock);
    }
  }
}

export function workflowPreview(
  proposal: WorkflowProposal | FrozenWorkflow,
): string {
  const definition =
    "workflow" in proposal ? proposal.workflow : proposal.definition;
  const route = (failure: FailureRoute) =>
    failure.action === "pause"
      ? "pause"
      : `repair → ${failure.stage}, ${failure.retries} retries`;
  return [
    `Workflow ${definition.name}${"revision" in definition ? ` · revision ${definition.revision}` : " · draft"}`,
    ...definition.stages.map(
      (stage) =>
        `${stage.id} [${stage.kind}]: ${stage.instructions}\n  ${stage.participants.map((p) => `@${p.department.id}${p.department.revision ? `#${p.department.revision}` : ""}: ${p.instructions}${p.validation ? ` (${p.validation.kind}${p.validation.kind === "tests" ? ": " + p.validation.checks.join(", ") : "; structured assessment with evidence"})` : ""}`).join("\n  ")}\n  All participants must succeed. On failure: ${route(stage.onFailure)}`,
    ),
    `Required final verification: repository checks, baseline tests, independent acceptance and mandatory reviewers according to risk. On failure: ${route(definition.finalVerification.onFailure)}`,
    ...("workflow" in proposal
      ? [
          `Proposed department revisions: ${JSON.stringify(proposal.departments, null, 2)}`,
          `Unresolved choices: ${proposal.unresolved.join("; ") || "none"}`,
          "Use /workflow save after reviewing. Saving does not execute this workflow.",
        ]
      : []),
  ].join("\n");
}
