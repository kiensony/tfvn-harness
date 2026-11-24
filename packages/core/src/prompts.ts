import { z } from "zod";

export const promptSettingsSchema = z
  .object({
    master: z.string().max(32000).optional(),
    departments: z
      .record(z.string().regex(/^[a-z][a-z0-9_-]*$/), z.string().max(16000))
      .optional(),
  })
  .strict();
export type PromptSettings = z.infer<typeof promptSettingsSchema>;

/** Project entries override personal defaults; an empty entry disables a default. */
export function resolvePrompts(config: {
  prompts?: PromptSettings;
  project: { prompts?: PromptSettings };
}): PromptSettings {
  const master = config.project.prompts?.master ?? config.prompts?.master;
  const departments = Object.fromEntries(
    Object.entries({
      ...config.prompts?.departments,
      ...config.project.prompts?.departments,
    }).filter(([, text]) => text.length > 0),
  );
  return {
    ...(master ? { master } : {}),
    ...(Object.keys(departments).length ? { departments } : {}),
  };
}

/** Check raw settings too, so an empty entry cannot conceal a misspelled target. */
export function validatePromptDepartments(
  prompts: PromptSettings | undefined,
  registry: Record<string, unknown>,
): void {
  for (const name of Object.keys(prompts?.departments ?? {}))
    if (!Object.hasOwn(registry, name))
      throw new Error(`Unknown department ${name} in prompts`);
}
