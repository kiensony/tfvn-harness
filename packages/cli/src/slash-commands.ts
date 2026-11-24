import { commands } from "../../core/src/departments.js";

export interface SlashSuggestion {
  label: string;
  description: string;
  value: string;
}

const descriptions: Record<string, string> = {
  plan: "Plan a task with the planner",
  build: "Implement a task with the developer",
  test: "Run a task with the test department",
  review: "Review with the review department",
  team: "List departments and assigned skills",
  tasks: "Show delegated task progress",
  diff: "Show candidate changes",
  context: "Toggle detailed event traces",
  model: "List model assignments",
  budget: "Show spending and limits",
  permissions: "Show or change session permissions",
  pause: "Pause active work",
  resume: "Resume persisted work",
  cancel: "Cancel active work",
  workflow: "Manage reusable workflows",
  skill: "Manage skills and assignments",
  prompt: "Manage master and department guidance",
};

const subcommands: Record<string, Record<string, string>> = {
  prompt: {
    show: "Show effective guidance [target]",
    set: "Set guidance <target> <text>",
    reset: "Restore inherited guidance <target>",
  },
  skill: {
    add: "Import a skill <path|https-url>",
    list: "List saved skills",
    show: "Inspect a skill <name> [revision]",
    assign: "Assign skills <department> <skills...>",
    unassign: "Remove skills <department> <skills...>",
  },
  workflow: {
    plan: "Plan or revise a workflow <name>",
    save: "Save the current workflow preview",
    list: "List saved workflows",
    show: "Inspect a workflow <name>",
    run: "Run a workflow <name> <request>",
  },
};

export function slashSuggestions(input: string): SlashSuggestion[] {
  if (/[\r\n]/.test(input)) return [];
  const command = /^([ \t]*)\/([a-z]*)$/.exec(input);
  if (command)
    return commands
      .filter((name) => name.startsWith(command[2]!))
      .map((name) => ({
        label: `/${name}`,
        description: descriptions[name] ?? `Run /${name}`,
        value: `${command[1]}/${name} `,
      }));
  const action = /^([ \t]*\/([a-z]+)[ \t]+)([a-z]*)$/.exec(input);
  if (!action) return [];
  return Object.entries(subcommands[action[2]!] ?? {})
    .filter(([name]) => name.startsWith(action[3]!))
    .map(([name, description]) => ({
      label: `/${action[2]} ${name}`,
      description,
      value: `${action[1]}${name} `,
    }));
}
