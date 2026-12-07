import { sessionRoot } from "./constants";
import type { JsonObject } from "./types";
import { globMatches } from "./utils";

export function coreEnvironment(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TERM",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
      ].includes(key) ||
      key.startsWith("LC_") ||
      key === "LANG"
    ) {
      result[key] = value;
    }
  }
  return result;
}

export function filteredEnvironment(policy: JsonObject | null): Record<string, string> {
  const effective = policy && typeof policy === "object" ? policy : {};
  const inherit = effective.inherit || "all";
  let env: Record<string, string> = {};

  if (inherit === "all") {
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
  } else if (inherit === "core") {
    env = coreEnvironment();
  }

  if (effective.ignore_default_excludes === false) {
    for (const key of Object.keys(env)) {
      if (/KEY|SECRET|TOKEN/i.test(key)) delete env[key];
    }
  }

  for (const pattern of effective.exclude || []) {
    for (const key of Object.keys(env)) {
      if (globMatches(String(pattern), key)) delete env[key];
    }
  }

  if (Array.isArray(effective.include_only)) {
    const kept: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (effective.include_only.some((pattern: any) => globMatches(String(pattern), key))) {
        kept[key] = value;
      }
    }
    env = kept;
  }

  for (const [key, value] of Object.entries(effective.set || {})) {
    env[key] = String(value);
  }
  env.FREEHAND_SESSION = sessionRoot;
  return env;
}
