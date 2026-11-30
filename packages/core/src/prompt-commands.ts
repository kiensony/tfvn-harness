import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isMap, parseDocument } from "yaml";
import type { Config } from "./config.js";
import {
  promptSettingsSchema,
  validatePromptDepartments,
  type PromptSettings,
} from "./prompts.js";
import { skillArguments } from "./skill-commands.js";

export function parsePromptArguments(text: string): string[] {
  try {
    return skillArguments(text);
  } catch {
    throw new Error("Unclosed quote in prompt command");
  }
}

const usage =
  "Use prompt show [master|department], set <master|@department> <text> (or --file <path>), or reset <master|department>; --project selects repository settings.";

function targetLabel(target: string): string {
  return target === "master" ? "Master" : "@" + target.replace(/^@/, "");
}

function entry(config: Config, target: string, project: boolean) {
  const department = target.replace(/^@/, "");
  const read = (settings: PromptSettings | undefined) =>
    target === "master"
      ? settings?.master
      : settings?.departments?.[department];
  const local = read(config.project.prompts);
  const personal = read(config.prompts);
  const override = project ? local : personal;
  return {
    target,
    source:
      local !== undefined
        ? "project"
        : personal !== undefined
          ? "user"
          : "default",
    guidance: local ?? personal ?? "",
    ...(override === undefined ? {} : { override }),
    ...(target === "master"
      ? {}
      : { baseRole: config.departments[department]!.instructions }),
  };
}

export async function executePromptCommand(
  options: { repository: string; config: Config; trustedPath?: string },
  argv: string[],
): Promise<{
  action: "show" | "set" | "reset";
  payload: Record<string, unknown>;
  text: string;
  config?: Config;
}> {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true,
    tokens: true,
    options: { project: { type: "boolean" }, file: { type: "string" } },
  });
  for (const name of ["project", "file"])
    if (
      tokens.filter((token) => token.kind === "option" && token.name === name)
        .length > 1
    )
      throw new Error(`Duplicate --${name} option`);
  const [action, rawTarget, ...textArgs] = positionals;
  if (!["show", "set", "reset"].includes(action ?? "")) throw new Error(usage);
  if (values.file !== undefined && action !== "set")
    throw new Error("--file is used only with prompt set");
  if (
    action === "show"
      ? positionals.length > 2
      : action === "reset"
        ? positionals.length !== 2
        : !rawTarget ||
          (values.file !== undefined
            ? textArgs.length !== 0
            : textArgs.length !== 1)
  )
    throw new Error(usage);
  const target =
    rawTarget === "@master" ? "@master" : rawTarget?.replace(/^@/, "");
  if (
    target !== undefined &&
    target !== "master" &&
    !Object.hasOwn(options.config.departments, target.replace(/^@/, ""))
  )
    throw new Error(`Unknown prompt department ${rawTarget}`);
  const project = values.project ?? false;
  const path = project
    ? join(options.repository, ".tfvn", "config.yaml")
    : resolve(
        options.trustedPath ??
          process.env.TFVN_CONFIG ??
          join(homedir(), ".config", "tfvn", "config.yaml"),
      );
  const layer = project ? "project" : "user";
  const show = (config: Config) => {
    const entries = (
      target
        ? [target]
        : [
            "master",
            ...Object.keys(config.departments).map((name) =>
              name === "master" ? "@master" : name,
            ),
          ]
    ).map((name) => entry(config, name, project));
    return {
      payload: { layer, path, entries },
      text: entries
        .map(
          (value) =>
            `${targetLabel(value.target)} · source: ${value.source} · editing: ${layer}\nGuidance: ${value.guidance || "(none)"}${value.override === undefined ? "\nCurrent layer: inherited" : value.override === "" ? "\nCurrent layer: disabled" : ""}${"baseRole" in value ? `\nBase role: ${value.baseRole}` : ""}`,
        )
        .join("\n\n"),
    };
  };
  if (action === "show") return { action, ...show(options.config) };
  if (project) {
    try {
      if (!(await lstat(dirname(path))).isDirectory())
        throw new Error(
          "Project prompt settings directory must be a directory, without a symlink",
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const text =
    action === "set"
      ? values.file !== undefined
        ? await readFile(resolve(options.repository, values.file), "utf8")
        : textArgs[0]!
      : undefined;
  let original = "";
  try {
    if (!(await lstat(path)).isFile())
      throw new Error("Prompt settings must be a regular file");
    original = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const document = parseDocument(original);
  if (document.errors.length)
    throw new Error(`Invalid YAML settings: ${document.errors[0]!.message}`);
  if (document.contents !== null && !isMap(document.contents))
    throw new Error("Prompt settings file must contain a YAML mapping");
  const settings = promptSettingsSchema.parse(
    (document.toJS() as { prompts?: unknown } | null)?.prompts ?? {},
  );
  validatePromptDepartments(settings, options.config.departments);
  const key =
    target === "master"
      ? ["prompts", "master"]
      : ["prompts", "departments", target!.replace(/^@/, "")];
  if (action === "set") document.setIn(key, text!);
  else {
    document.deleteIn(key);
    const departmentMap = document.getIn(["prompts", "departments"], true);
    if (isMap(departmentMap) && departmentMap.items.length === 0)
      document.deleteIn(["prompts", "departments"]);
    const promptMap = document.get("prompts", true);
    if (isMap(promptMap) && promptMap.items.length === 0)
      document.delete("prompts");
  }
  const updated = promptSettingsSchema.parse(
    (document.toJS() as { prompts?: unknown } | null)?.prompts ?? {},
  );
  validatePromptDepartments(updated, options.config.departments);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.tfvn-prompt-${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(document.toString(), "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  const config: Config = project
    ? {
        ...options.config,
        project: { ...options.config.project, prompts: updated },
      }
    : { ...options.config, prompts: updated };
  const result = show(config);
  return {
    action: action as "set" | "reset",
    ...result,
    text: `${action === "set" ? "Saved" : "Reset"} ${target === "master" ? "master" : targetLabel(target!)} prompt in ${layer} settings. Applies to new runs.\n\n${result.text}`,
    config,
  };
}
