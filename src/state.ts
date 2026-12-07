import type { JsonObject, Provider } from "./types";

export type RuntimeState = {
  cfg: JsonObject;
  provider: Provider;
  items: JsonObject[];
  queuedHarnessNotes: string[];
  meta: JsonObject;
  chatOmitStreamOptions: boolean;
};

export const runtime: RuntimeState = {
  cfg: {},
  provider: undefined as unknown as Provider,
  items: [],
  queuedHarnessNotes: [],
  meta: {},
  chatOmitStreamOptions: false,
};


