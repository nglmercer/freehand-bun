import { expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/constants";

test("kilo-free is the zero-configuration default provider", () => {
  expect(DEFAULT_CONFIG.provider).toBe("kilo-free");
  expect(DEFAULT_CONFIG.model).toBe("kilo-auto/free");
  expect(DEFAULT_CONFIG.api_base).toBe("https://ai-gateway.kilo.ai/api/v1");
  expect(DEFAULT_CONFIG.api_key_env).toBe("KILO_API_KEY");
});
