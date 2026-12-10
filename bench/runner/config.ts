import { readFileSync } from "node:fs";
import type { Rate, Settings, Target } from "./contracts";

const safe = /^[A-Za-z0-9._:+/@-]{1,180}$/;
export const isModelId = (value: string) => safe.test(value) && !["auto","default","fallback"].includes(value.toLowerCase());
export const isProviderId = (value: string) => /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const rateValue = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1_000_000;

export function readTargets(file: string): Target[] {
  const list = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(list) || !list.length || list.length > 50) throw new Error("Provide 1–50 model targets");
  const ids = new Set<string>();
  return list.map((x: any) => {
    if (!x || ![x.id,x.provider,x.model].every(v => typeof v === "string" && safe.test(v))
      || x.id.includes("/") || x.provider.includes("/") || typeof x.label !== "string"
      || !x.label.trim() || x.label.length > 120 || /[\x00-\x1f\x7f]/.test(x.label)
      || ["auto","default","fallback"].includes(x.model.toLowerCase()) || ids.has(x.id)) {
      throw new Error("Invalid or duplicate target. Use an explicit provider and model, never auto/fallback.");
    }
    ids.add(x.id);
    return {id:x.id,label:x.label,provider:x.provider,model:x.model};
  });
}

export function readRates(file: string): Rate[] {
  const rows = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(rows) || rows.length > 1000) throw new Error("Invalid rate card");
  const keys = new Set<string>();
  return rows.map((r: any) => {
    const time = typeof r?.effectiveAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.effectiveAt)
      ? Date.parse(r.effectiveAt + "T00:00:00Z") : NaN;
    if (!r || ![r.provider,r.model].every(v => typeof v === "string" && safe.test(v)) || r.provider.includes("/")
      || !Number.isFinite(time) || new Date(time).toISOString().slice(0,10) !== r.effectiveAt
      || typeof r.source !== "string" || r.source.length > 300 || !r.source.trim()
      || (r.cachePolicy !== undefined && !["reported","uncached-list"].includes(r.cachePolicy))
      || !rateValue(r.inputPerMTok) || !rateValue(r.outputPerMTok)
      || [r.cachedInputPerMTok,r.cacheWritePerMTok].some(v => v !== undefined && !rateValue(v))) {
      throw new Error("Invalid rate entry: require provider/model, dated source and nonnegative USD per million rates");
    }
    const key = JSON.stringify([r.provider, r.model, r.effectiveAt]);
    if (keys.has(key)) throw new Error("Duplicate rate entry");
    keys.add(key);
    const {provider,model,effectiveAt,source,cachePolicy,inputPerMTok,outputPerMTok,cachedInputPerMTok,cacheWritePerMTok} = r;
    return {provider,model,effectiveAt,source,cachePolicy,inputPerMTok,outputPerMTok,cachedInputPerMTok,cacheWritePerMTok};
  });
}

export function matchingRate(rates: Rate[], t: Target, date: string): Rate | null {
  return rates.filter(r => r.provider === t.provider && r.model === t.model && r.effectiveAt <= date.slice(0, 10))
    .sort((a,b) => b.effectiveAt.localeCompare(a.effectiveAt))[0] ?? null;
}

export function baseUrl(value: string): string {
  const u = new URL(value);
  if ((u.protocol !== "https:" && !(u.protocol === "http:" && ["127.0.0.1","[::1]","localhost"].includes(u.hostname)))
    || u.search || u.hash || u.username || u.password || !u.pathname.replace(/\/$/,"").endsWith("/v1")) {
    throw new Error("Use an HTTPS base URL ending in /v1, or HTTP on loopback; no query or credentials");
  }
  return u.href.replace(/\/$/,"");
}

export function bounds(values: Record<string, string | boolean | undefined>): Settings {
  const int = (key: string, fallback: number, min: number, max: number) => {
    const v = values[key] === undefined ? fallback : Number(values[key]);
    if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error("--"+key+" must be between "+min+" and "+max);
    return v;
  };
  const profile = values.profile ?? "standard";
  if (profile !== "standard" && profile !== "bash-only") throw new Error("Invalid --profile");
  return {
    profile,
    repeats: int("repeats",3,1,15), timeoutMs: int("timeout-ms",90_000,100,900_000),
    maxTurns: int("max-turns",12,1,60), maxRequests: int("max-requests",16,1,100),
    maxOutputTokens: int("max-output-tokens",2048,16,32000),
  };
}
