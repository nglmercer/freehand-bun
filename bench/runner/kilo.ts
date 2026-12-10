import type { Rate, Target } from "./contracts";

export const kiloFreeBase = "https://ai-gateway.kilo.ai/api/v1";

export const kiloTargets: Target[] = [
  { id:"muse-ember", label:"Muse Ember 1.1 (free)", provider:"Meta", model:"meta/muse-ember-1.1:free" },
  { id:"nemotron-super-vl", label:"Nemotron 3.5 Super VL (free)", provider:"Nvidia", model:"nvidia/nemotron-3.5-super-vl:free" },
];

export function isFreeToolModel(row: any): boolean {
  if (typeof row?.id !== "string" || !row.id.endsWith(":free") || row.isFree !== true
    || !row.pricing || typeof row.pricing !== "object" || !row.supported_parameters?.includes?.("tools")) return false;
  const zero = (v: unknown) => (typeof v === "string" && v.trim() !== "" || typeof v === "number") && Number(v) === 0;
  // A paid or unknown ancillary price must not turn a free run into a charge.
  return zero(row.pricing.prompt) && zero(row.pricing.completion)
    && Object.entries(row.pricing).every(([key,value]) => key === "discount" || zero(value));
}

export async function kiloCatalog(targets: Target[]) {
  const response = await fetch(kiloFreeBase + "/models", {
    redirect:"error", signal:AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error("Kilo's free catalog returned HTTP " + response.status);
  const body = await response.json() as { data?: unknown[] };
  const free = Array.isArray(body.data) ? body.data.filter(isFreeToolModel) : [];
  for (const target of targets) {
    if (!free.some((x: any) => x.id === target.model)) {
      throw new Error("No currently advertised free, tool-capable offer for " + target.model);
    }
  }
}

export function kiloFreeRates(targets: Target[]): Rate[] {
  return targets.map(t => ({ provider:t.provider,model:t.model, effectiveAt:new Date().toISOString().slice(0,10),
    source:kiloFreeBase+"/models (anonymous free offer; catalog checked at run start)",
    inputPerMTok:0,cachedInputPerMTok:0,cacheWritePerMTok:0,outputPerMTok:0 }));
}
