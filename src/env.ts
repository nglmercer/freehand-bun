import { sessionRoot } from "./constants";
import type { JsonObject } from "./types";
import { globMatches } from "./utils";

const POSIX_CORE_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "FREEHAND_SESSION",
]);

const WINDOWS_CORE_ENV = new Set(["SYSTEMROOT", "COMSPEC", "PATHEXT", "TEMP", "TMP"]);

export function coreEnvironment(): Record<string, string> {
  const result: Record<string, string> = {};
  const core = process.platform === "win32" ? new Set([...POSIX_CORE_ENV, ...WINDOWS_CORE_ENV]) : POSIX_CORE_ENV;
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && core.has(key)) result[key] = value;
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

  if (effective.ignore_default_excludes !== true) {
    for (const key of Object.keys(env)) {
      if (/KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL/i.test(key) || /(^|_)AUTH(_|$)/i.test(key)) delete env[key];
    }
  }

  for (const pattern of effective.exclude || []) {
    for (const key of Object.keys(env)) {
      if (globMatches(String(pattern).toUpperCase(), key.toUpperCase())) delete env[key];
    }
  }

  if (Array.isArray(effective.include_only)) {
    const kept: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (effective.include_only.some((pattern: any) => globMatches(String(pattern).toUpperCase(), key.toUpperCase()))) {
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
