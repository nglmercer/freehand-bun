import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runtime } from "./state";

const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md"];

function gitRoot(cwd: string): string | null {
  let current = path.resolve(cwd);
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function directoryChain(root: string, cwd: string): string[] {
  const chain: string[] = [];
  let current = path.resolve(cwd);
  while (true) {
    chain.unshift(current);
    if (current === root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain;
}

export function projectInstructionFiles(cwd: string): string[] {
  const resolved = path.resolve(cwd);
  const root = gitRoot(resolved) || resolved;
  const found: string[] = [];
  for (const dir of directoryChain(root, resolved)) {
    for (const name of PROJECT_FILES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        found.push(candidate);
        break;
      }
    }
  }
  return found;
}

function environmentText(cwd: string): string {
  const lines = [
    `cwd: ${cwd}`,
    `os: ${os.type()} ${os.release()} (${process.arch})`,
    `shell: ${path.basename(process.env.SHELL || (process.platform === "win32" ? "cmd.exe" : "sh"))} (persistent interactive terminal)`,
    `date: ${new Date().toISOString().slice(0, 10)}`,
  ];
  const root = gitRoot(cwd);
  if (root) lines.push(`git repository: ${root}`);
  return lines.join("\n");
}

type SkillInfo = {
  name: string;
  description: string;
  path: string;
};

function frontMatter(text: string): Record<string, string> {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return {};
  const result: Record<string, string> = {};
  let key: string | null = null;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    if (key && /^[ \t]/.test(line)) {
      result[key] = `${result[key]} ${line.trim()}`.trim();
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ([">", "|", ">-", "|-"].includes(value)) value = "";
    result[key] = value.replace(/^['"]|['"]$/g, "");
  }
  return result;
}

function truthy(value: string | undefined): boolean {
  return ["true", "yes", "1"].includes((value || "").trim().toLowerCase());
}

function skillDirectories(cwd: string): string[] {
  const resolved = path.resolve(cwd);
  const root = gitRoot(resolved) || resolved;
  const dirs: string[] = [];
  for (const base of [...new Set([root, resolved])]) {
    dirs.push(path.join(base, ".agents", "skills"), path.join(base, ".freehand", "skills"));
  }
  return dirs;
}

function projectSkills(cwd: string): SkillInfo[] {
  const found = new Map<string, SkillInfo>();
  for (const root of skillDirectories(cwd)) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const skillPath = path.join(root, entry.name, "SKILL.md");
      try {
        if (!fs.existsSync(skillPath)) continue;
        const meta = frontMatter(fs.readFileSync(skillPath, "utf8").slice(0, 8000));
        if (truthy(meta["disable-model-invocation"])) continue;
        const name = meta.name || entry.name;
        found.set(name, {
          name,
          description: (meta.description || "").replace(/\s+/g, " ").slice(0, 500),
          path: skillPath,
        });
      } catch {}
    }
  }
  return [...found.values()];
}

function readLimited(filePath: string, maxChars: number): string {
  const text = fs.readFileSync(filePath, "utf8");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…[truncated; full file: ${filePath}]`;
}

export function contextBlock(): string {
  if (runtime.cfg.include_environment_context === false && runtime.cfg.load_project_instructions === false) return "";
  const cwd = path.resolve(String(runtime.cfg.workdir || "."));
  const maxChars = Number(runtime.cfg.context_max_chars || 40000);
  const parts: string[] = [];
  if (runtime.cfg.include_environment_context !== false) {
    parts.push(`<environment>\n${environmentText(cwd)}\n</environment>`);
  }

  const userInstructions = path.join(os.homedir(), ".freehand", "AGENTS.md");
  if (runtime.cfg.load_user_instructions === true && fs.existsSync(userInstructions)) {
    try {
      parts.push(`<user_instructions path="${userInstructions}">\n${readLimited(userInstructions, maxChars).trim()}\n</user_instructions>`);
    } catch {}
  }

  if (runtime.cfg.load_project_instructions !== false) {
    for (const filePath of projectInstructionFiles(cwd)) {
      try {
        parts.push(`<project_instructions path="${filePath}">\n${readLimited(filePath, maxChars).trim()}\n</project_instructions>`);
      } catch {}
    }
  }

  if (runtime.cfg.load_project_skills !== false) {
    const skills = projectSkills(cwd);
    if (skills.length > 0) {
      const rows = skills.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`).join("\n");
      parts.push(`<skills>\nInstructions for particular kinds of task, one file each. Read a file when the task matches its description.\n${rows}\n</skills>`);
    }
  }
  return parts.length > 0 ? `<context>\n${parts.join("\n")}\n</context>\n\n` : "";
}
