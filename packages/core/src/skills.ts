import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { protectedPath } from "./paths.js";
import { runProcess } from "./process.js";

const nameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const skillReferenceSchema = z.union([
  nameSchema,
  z
    .object({ name: nameSchema, revision: z.number().int().positive() })
    .strict(),
]);
export type SkillReference = z.infer<typeof skillReferenceSchema>;
export const skillName = (ref: SkillReference) =>
  typeof ref === "string" ? ref : ref.name;
export function skillPath(path: string): string {
  if (
    !path ||
    isAbsolute(path) ||
    /[\\\0\r\n]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    protectedPath(path)
  )
    throw new Error("Unsafe skill path");
  return path;
}
export const skillDefinitionSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: nameSchema,
    description: z.string().trim().min(1).max(2048),
    instructions: z.string().trim().min(1).max(64000),
    revision: z.number().int().positive(),
    files: z.record(
      z.string().refine((path) => {
        try {
          skillPath(path);
          return true;
        } catch {
          return false;
        }
      }),
      z.string().max(1000000),
    ),
    source: z
      .object({
        kind: z.enum(["local", "git", "builtin"]),
        location: z.string(),
        path: z.string().optional(),
        ref: z.string().optional(),
        commit: z.string().optional(),
      })
      .strict(),
  })
  .strict();
export type SkillDefinition = z.infer<typeof skillDefinitionSchema>;
export interface SkillImportOptions {
  git?: boolean;
  path?: string;
  ref?: string;
  signal?: AbortSignal;
}
const ignored = (path: string) =>
  protectedPath(path) ||
  path.split("/").some((part) => ["node_modules", ".DS_Store"].includes(part));

/** Import data only. Git blobs are read directly, without checkout, hooks or filters. */
export async function importSkill(
  source: string,
  options: SkillImportOptions = {},
): Promise<Omit<SkillDefinition, "revision">> {
  const files: Record<string, string> = {};
  let bytes = 0;
  const add = (path: string, content: Buffer) => {
    skillPath(path);
    bytes += content.length;
    if (
      Object.keys(files).length >= 100 ||
      bytes > 4_000_000 ||
      content.length > 1_000_000
    )
      throw new Error(
        "Skill bundle exceeds the file or size limit (100 files, 1 MB per file, 4 MB total)",
      );
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    if (text.includes("\0"))
      throw new Error(`Skill file must be UTF-8 text: ${path}`);
    files[path] = text;
  };
  let origin: SkillDefinition["source"];
  if (options.git || /^https:\/\//i.test(source)) {
    const subdir =
      options.path && options.path !== "."
        ? skillPath(options.path.replace(/\/$/, ""))
        : "";
    const local = isAbsolute(source);
    if (!local) {
      let url: URL;
      try {
        url = new URL(source);
      } catch {
        throw new Error(
          "Git skill source must be an HTTPS URL or absolute local repository path",
        );
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error(
          "Git skill source must be HTTPS without embedded credentials, query or fragment",
        );
    }
    if (
      options.ref &&
      (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(options.ref) ||
        options.ref.includes(".."))
    )
      throw new Error("Invalid Git skill ref; use a branch or tag name");
    const temporary = await mkdtemp(join(tmpdir(), "tfvn-skill-import-"));
    const repository = join(temporary, "repository.git");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    });
    const git = async (args: string[], binary = false) => {
      const result = await runProcess(
        [
          "git",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "protocol.allow=never",
          "-c",
          `protocol.${local ? "file" : "https"}.allow=always`,
          ...args,
        ],
        {
          env,
          timeoutMs: 120000,
          signal: options.signal,
          maxBytes: 4_000_000,
          stdoutEncoding: binary ? "base64" : "utf8",
        },
      );
      if (result.exitCode !== 0)
        throw new Error(`Git skill import failed: ${result.stderr.trim()}`);
      return result.stdout;
    };
    try {
      await git([
        "clone",
        "--bare",
        "--no-local",
        "--depth",
        "1",
        "--single-branch",
        ...(options.ref ? ["--branch", options.ref] : []),
        "--",
        source,
        repository,
      ]);
      const commit = (
        await git(["--git-dir", repository, "rev-parse", "HEAD"])
      ).trim();
      const tree = await git([
        "--git-dir",
        repository,
        "ls-tree",
        "-r",
        "-z",
        "--long",
        commit,
        "--",
        subdir || ".",
      ]);
      for (const entry of tree.split("\0").filter(Boolean)) {
        const match = /^(\d+) (\w+) ([a-f0-9]+) +(-|\d+)\t([\s\S]+)$/.exec(
          entry,
        );
        if (!match) throw new Error("Malformed Git skill tree");
        const [, mode, type, hash, size, path] = match;
        const relative = subdir ? path!.slice(subdir.length + 1) : path!;
        if (subdir && !path!.startsWith(subdir + "/")) continue;
        if (ignored(relative)) continue;
        if (type !== "blob" || !["100644", "100755"].includes(mode!))
          throw new Error("Symlinks and submodules are not allowed in skills");
        if (
          Number(size) > 1_000_000 ||
          bytes + Number(size) > 4_000_000 ||
          Object.keys(files).length >= 100
        )
          throw new Error("Skill bundle exceeds file or size limit");
        const content = await git(
          ["--git-dir", repository, "cat-file", "blob", hash!],
          true,
        );
        add(relative, Buffer.from(content, "base64"));
      }
      origin = {
        kind: "git",
        location: source,
        path: subdir || ".",
        ...(options.ref ? { ref: options.ref } : {}),
        commit,
      };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  } else {
    if (options.ref || options.path)
      throw new Error("--ref and --path require a Git import");
    const absolute = resolve(source);
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink())
      throw new Error("Symlink skill sources are not allowed");
    if (stat.isFile()) {
      if (stat.size > 1_000_000)
        throw new Error("Skill file exceeds size limit");
      add("SKILL.md", await readFile(absolute));
    } else if (stat.isDirectory()) {
      const walk = async (path = "") => {
        for (const entry of (
          await readdir(join(absolute, path), { withFileTypes: true })
        ).sort((a, b) => a.name.localeCompare(b.name))) {
          options.signal?.throwIfAborted();
          const relative = path ? `${path}/${entry.name}` : entry.name;
          if (ignored(relative)) continue;
          skillPath(relative);
          if (entry.isSymbolicLink())
            throw new Error("Symlinks are not allowed in skills");
          if (entry.isDirectory()) await walk(relative);
          else if (entry.isFile()) {
            if ((await lstat(join(absolute, relative))).size > 1_000_000)
              throw new Error("Skill file exceeds size limit");
            add(relative, await readFile(join(absolute, relative)));
          } else throw new Error("Skills can contain only regular files");
        }
      };
      await walk();
    } else throw new Error("Skill source must be a file or directory");
    origin = { kind: "local", location: absolute };
  }
  const document = files["SKILL.md"];
  const match =
    document &&
    /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(document);
  if (!match)
    throw new Error(
      "SKILL.md requires YAML frontmatter with name and description",
    );
  const metadata = z
    .object({
      name: nameSchema,
      description: z.string().trim().min(1).max(2048),
    })
    .parse(parse(match[1]!));
  const { revision: _, ...skill } = skillDefinitionSchema.parse({
    schemaVersion: 1,
    ...metadata,
    instructions: match[2],
    revision: 1,
    files,
    source: origin,
  });
  return skill;
}

export function skillInstructions(skills: SkillDefinition[]): string {
  if (!skills.length) return "";
  return `Assigned skills (guidance only; existing scope and permissions still apply). Use skill_read for bundled supporting files. Scripts are data and never run automatically.\n${skills.map((skill) => `Skill ${skill.name} revision ${skill.revision}: ${skill.description}\n${skill.instructions}\nBundled files: ${JSON.stringify(Object.keys(skill.files))}`).join("\n\n")}`;
}
