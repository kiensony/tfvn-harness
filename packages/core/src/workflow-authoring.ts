import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type ControllerOptions, parseJson } from "./controller.js";
import {
  type DepartmentSpec,
  type TaskResult,
  type Usage,
} from "./contracts.js";
import { AgentRuntime, type AgentOutput } from "./runtime.js";
import { ToolBroker, PermissionPolicy } from "./tools.js";
import { digest } from "./artifacts.js";
import type { SkillDefinition } from "./skills.js";
import { resolvePrompts, type PromptSettings } from "./prompts.js";
import {
  WorkflowLibrary,
  workflowProposalSchema,
  workflowPreview,
  builtinToolNames,
  type WorkflowProposal,
} from "./workflow-library.js";

interface DraftState {
  schemaVersion: 1;
  id: string;
  name: string;
  active: boolean;
  turns: { user: string; assistant: string }[];
  proposal?: WorkflowProposal;
  pending?: {
    id: string;
    request: string;
    context: string;
    skills?: SkillDefinition[];
    prompts?: PromptSettings;
  };
  usageByTurn?: Record<string, Usage>;
  artifacts?: string[];
}
const responseSchema = workflowProposalSchema.extend({
  message: z.string().min(1),
});
export function baseDepartments(
  options: ControllerOptions,
): Record<string, DepartmentSpec> {
  return Object.fromEntries(
    Object.entries(options.config.departments).filter(
      ([id]) => !options.config.personalDepartmentIds?.includes(id),
    ),
  );
}
export function controllerLibrary(options: ControllerOptions) {
  return new WorkflowLibrary(options.libraryPath, [
    ...builtinToolNames,
    ...(options.extensions?.definitions().map((t) => t.name) ?? []),
  ]);
}
/** Draft inference has read authority only; library writes are a separate explicit command. */
export class WorkflowAuthoring {
  constructor(readonly options: ControllerOptions) {}
  active(session: string) {
    return !!this.options.journal.checkpoint<DraftState>(
      session,
      "workflowDraft",
    )?.active;
  }
  deactivate(session: string) {
    const draft = this.options.journal.checkpoint<DraftState>(
      session,
      "workflowDraft",
    );
    if (draft?.active)
      this.options.journal.saveCheckpoint(session, "workflowDraft", {
        ...draft,
        active: false,
      });
  }
  async handle(
    session: string,
    text: string,
    opts: { signal?: AbortSignal; resume?: boolean } = {},
  ): Promise<TaskResult> {
    const o = this.options,
      j = o.journal,
      library = controllerLibrary(o);
    const owner = randomUUID();
    if (!j.acquire(`session:${session}`, owner))
      throw new Error("Session is already running");
    const abort = new AbortController();
    const signal = AbortSignal.any([
      opts.signal ?? new AbortController().signal,
      abort.signal,
    ]);
    const lease = setInterval(() => {
      if (!j.renew(`session:${session}`, owner))
        abort.abort(new Error("Lost session lease"));
    }, 15000);
    lease.unref();
    const emit = (type: string, payload: unknown) => {
      const event = j.append(session, type, payload);
      o.onEvent?.(event);
    };
    let draft = j.checkpoint<DraftState>(session, "workflowDraft");
    const save = () => j.saveCheckpoint(session, "workflowDraft", draft);
    let summary = "",
      status: TaskResult["status"] = "completed";
    try {
      const command = /^\s*\/workflow\s+(\w+)(?:\s+([\s\S]*))?$/.exec(text);
      const action = command?.[1];
      const args = command?.[2]?.trim() ?? "";
      if (action === "list") {
        summary =
          (await library.list())
            .map((w) => `${w.name} · revision ${w.revision}`)
            .join("\n") || "No saved workflows.";
      } else if (action === "show") {
        summary = workflowPreview(await library.load(args, baseDepartments(o)));
      } else if (action === "save") {
        if (!draft?.proposal || draft.pending)
          throw new Error("No completed workflow preview to save");
        const frozen = await library.save(draft.proposal, baseDepartments(o));
        const base = baseDepartments(o);
        o.config.departments = await library.registry(base);
        o.config.personalDepartmentIds = Object.keys(
          o.config.departments,
        ).filter((id) => !Object.hasOwn(base, id));
        draft.active = false;
        save();
        summary = `Saved workflow ${frozen.definition.name} revision ${frozen.definition.revision}. Saving does not start execution.`;
        emit("workflow.saved", frozen);
      } else if (opts.resume && draft?.active && !draft.pending) {
        summary = draft.proposal
          ? workflowPreview(draft.proposal)
          : "Continue the workflow planning conversation.";
      } else {
        if (action && action !== "plan")
          throw new Error(
            "Use /workflow plan <name>, save, list, show <name>, or run <name> <request>",
          );
        if (action === "plan") {
          const [name, ...request] = args.split(/\s+/);
          if (!name || !/^[a-z][a-z0-9_-]{0,63}$/.test(name))
            throw new Error("Workflow name must be a lowercase identifier");
          if (draft?.name !== name || !draft.active) {
            const existing = (await library.list()).find(
              (w) => w.name === name,
            );
            draft = {
              schemaVersion: 1,
              id: randomUUID(),
              name,
              active: true,
              turns: [],
            };
            if (existing) {
              const { revision: _, ...workflow } = existing;
              draft.proposal = { workflow, departments: [], unresolved: [] };
            }
          }
          if (draft.pending)
            throw new Error(
              "Planning was interrupted; use /resume before revising the draft",
            );
          text =
            request.join(" ") ||
            `Plan the reusable workflow ${name}. Gather unresolved choices before saving.`;
        }
        if (!draft?.active) throw new Error("Start with /workflow plan <name>");
        if (draft.pending && !opts.resume)
          throw new Error(
            "Planning was interrupted; use /resume before revising the draft",
          );
        if (!draft.pending) {
          draft.pending = {
            id: randomUUID(),
            request: text,
            context: JSON.stringify({
              name: draft.name,
              previousDraft: draft.proposal,
              conversation: draft.turns,
              departments: o.config.departments,
              availableTools: library.tools,
              availableSkills: await library.listSkills(),
            }),
            skills: await library.resolveSkills(o.config.departments.planner!),
            prompts: resolvePrompts(o.config),
          };
          save();
        }
        const role = {
          ...o.config.departments.planner!,
          capabilities: ["read" as const],
          tools: ["files", "read", "search", "git_diff"],
        };
        if (draft.pending.skills) {
          delete role.skills;
          if (draft.pending.skills.length)
            role.skills = draft.pending.skills.map((skill) => ({
              name: skill.name,
              revision: skill.revision,
            }));
        }
        role.instructions += `\nWORKFLOW AUTHORING CONTRACT: Discuss and design only. Department mentions describe the draft; never launch workers. Return ONLY JSON matching ${JSON.stringify(z.toJSONSchema(responseSchema, { io: "input" }))}. Workflow name must be ${draft.name}. Gather stage responsibilities, pass conditions, models, tools, capabilities, failure routes and retry limits. Use $project as a check selector to stay reusable across repositories. A selected repair route defaults to two retries. Unknown choices belong in unresolved and in the message as questions. New departments require full profiles; never shadow a built-in or project profile. Assign existing availableSkills by name in a department's skills array when requested; missing skills must be imported with /skill add before saving. Include every stage, proposed department revision, and mandatory final verification in each complete proposal. Execution is local; operations prepare and validate, never deploy.`;
        const runtime = new AgentRuntime({
          journal: j,
          artifacts: o.artifacts,
          prompts: draft.pending.prompts ?? resolvePrompts(o.config),
          adapter: o.adapter(role),
          broker: new ToolBroker(
            o.repository,
            new PermissionPolicy(["read"]),
            o.artifacts,
            o.sandbox,
            {
              readOnly: true,
              secretPaths: o.config.project.secretPaths,
              skills: draft.pending.skills,
            },
          ),
          limits: {
            task: o.config.limits.taskDollars,
            session: o.config.limits.sessionDollars,
            daily: o.config.limits.dailyDollars,
          },
          onEvent: o.onEvent,
        });
        const turnId = draft.pending.id;
        const taskId = `workflow-plan:${draft.id}:${turnId}`;
        let output: AgentOutput;
        try {
          output = await runtime.run(
            {
              schemaVersion: 1,
              id: taskId,
              sessionId: session,
              department: "planner",
              request: draft.pending.request,
              dependencies: [],
              snapshot: "workflow-authoring",
              requirements: digest(draft.pending.context),
              permissions: ["read"],
              placement: "local",
              generation: 1,
              budget: {
                dollars: o.config.limits.taskDollars,
                steps: o.config.limits.steps,
                durationMs: o.config.limits.durationMs,
                maxOutputTokens: o.config.limits.maxOutputTokens,
              },
            },
            role,
            { signal, context: draft.pending.context },
          );
        } finally {
          const checkpoint = j.checkpoint<{
            usage: Usage;
            artifacts: string[];
          }>(session, `agent:${taskId}`);
          if (checkpoint) {
            draft.usageByTurn ??= {};
            draft.usageByTurn[turnId] = checkpoint.usage;
            draft.artifacts = [
              ...new Set([...(draft.artifacts ?? []), ...checkpoint.artifacts]),
            ];
            save();
          }
        }
        let response: z.infer<typeof responseSchema>;
        try {
          response = responseSchema.parse(parseJson(output.text));
        } catch (error) {
          delete draft.pending;
          save();
          throw error;
        }
        if (response.workflow.name !== draft.name) {
          delete draft.pending;
          save();
          throw new Error("Planner changed the workflow name");
        }
        const { message, ...proposal } = response;
        draft.turns.push({
          user: draft.pending.request,
          assistant: output.text,
        });
        draft.proposal = proposal;
        delete draft.pending;
        save();
        summary = `${message}\n\n${workflowPreview(proposal)}`;
        emit("workflow.preview", {
          schemaVersion: 1,
          draftId: draft.id,
          proposal,
          text: summary,
        });
      }
    } catch (error) {
      status = signal.aborted
        ? signal.reason?.message === "paused"
          ? "paused"
          : "cancelled"
        : "blocked";
      summary = error instanceof Error ? error.message : String(error);
    } finally {
      clearInterval(lease);
      j.release(`session:${session}`, owner);
    }
    const result: TaskResult = {
      schemaVersion: 1,
      id: draft?.id ?? randomUUID(),
      status,
      summary,
      artifacts: draft?.artifacts ?? [],
      checks: [],
      reviews: [],
      usage: Object.values(draft?.usageByTurn ?? {}).reduce(
        (total, usage) => ({
          inputTokens: total.inputTokens + usage.inputTokens,
          outputTokens: total.outputTokens + usage.outputTokens,
          cost: total.cost + usage.cost,
        }),
        { inputTokens: 0, outputTokens: 0, cost: 0 },
      ),
      blockers: status === "completed" ? [] : [summary],
    };
    j.setStatus(session, status);
    emit("run.completed", result);
    return result;
  }
}
