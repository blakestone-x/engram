import { afterEach, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempVault } from "./_testutil.js";
import { buildVectors, invalidateVectors, OpenAIEmbeddingProvider, semanticSearch } from "./embeddings.js";
import { addMemory } from "./vault.js";

afterEach(() => {
  vi.restoreAllMocks();
  invalidateVectors();
  cleanupTempDirs();
});

it("filters vector-only hits before the rank cutoff and excludes deprecated memories by default", async () => {
  const vault = makeTempVault();
  vault.config.embeddings = { provider: "openai" };
  vi.spyOn(OpenAIEmbeddingProvider.prototype, "embed").mockImplementation(async (texts) =>
    texts.map((text) => text.startsWith("Eligible") ? [1, 1] : [1, 0]),
  );
  // At limit 1, the five closer vectors would fill the entire unfiltered shortlist.
  addMemory(vault, { title: "Other tier", tier: "working", type: "fact" });
  addMemory(vault, { title: "Other type", tier: "semantic", type: "note" });
  addMemory(vault, { title: "Disputed", tier: "semantic", type: "fact", status: "disputed" });
  addMemory(vault, { title: "Retired", tier: "semantic", type: "fact", status: "deprecated" });
  addMemory(vault, { title: "Eligible", tier: "semantic", type: "fact" });
  addMemory(vault, { title: "Other namespace", tier: "semantic", type: "fact", scope: "blue" });
  await buildVectors(vault);

  const hits = await semanticSearch(vault, "unrelated", { scope: "red", tier: "semantic", type: "fact", status: "active", limit: 1 });
  expect(hits.map((hit) => hit.title)).toEqual(["Eligible"]);
  const defaults = await semanticSearch(vault, "unrelated", 10);
  expect(defaults).toHaveLength(5);
  expect(defaults.map((hit) => hit.title)).not.toContain("Retired");
  const retired = await semanticSearch(vault, "unrelated", { status: "deprecated" });
  expect(retired.map((hit) => hit.title)).toEqual(["Retired"]);
});
