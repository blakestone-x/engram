import { afterEach, describe, expect, it } from "vitest";
import { buildIndex, search } from "./search.js";
import { addMemory } from "./vault.js";
import { cleanupTempDirs, makeTempVault } from "./_testutil.js";

afterEach(cleanupTempDirs);

describe("search / BM25", () => {
  it("ranks an exact title-term match above a body-only match", () => {
    const vault = makeTempVault();
    addMemory(vault, {
      title: "Photosynthesis basics",
      tier: "semantic",
      body: "An overview of how plants convert light.",
    });
    addMemory(vault, {
      title: "Garden notes",
      tier: "episodic",
      body: "Today I read about photosynthesis in the greenhouse.",
    });
    buildIndex(vault);

    const hits = search(vault, "photosynthesis");
    expect(hits.length).toBe(2);
    expect(hits[0].title).toBe("Photosynthesis basics");
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it("keeps stable ties and stronger late matches when trimming lexical batches", () => {
    const vault = makeTempVault();
    for (let i = 0; i < 12; i++) {
      addMemory(vault, { title: `Bulletin ${i}`, tier: "semantic", body: "quartz" });
    }
    addMemory(vault, { title: "Quartz guide", tier: "semantic", body: "quartz" });
    const all = search(vault, "quartz", { limit: 13 });
    expect(all[0].title).toBe("Quartz guide");
    for (const limit of [0, 1, 2, 3, 5]) {
      expect(search(vault, "quartz", { limit })).toEqual(all.slice(0, limit));
    }
  });

  it("a tier filter excludes other tiers", () => {
    const vault = makeTempVault();
    addMemory(vault, { title: "Kubernetes scheduler", tier: "semantic", body: "scheduler internals" });
    addMemory(vault, { title: "Kubernetes outage", tier: "episodic", body: "the scheduler crashed" });
    buildIndex(vault);

    const hits = search(vault, "kubernetes scheduler", { tier: "episodic" });
    expect(hits.length).toBe(1);
    expect(hits[0].tier).toBe("episodic");
  });

  it("rebuilds the cached index when stemming changes in either direction", () => {
    const vault = makeTempVault();
    const note = addMemory(vault, { title: "Routing worksheets", tier: "semantic" });
    const ids = (query: string) => search(vault, query).map((hit) => hit.id);
    expect(ids("rout")).toEqual([note.frontmatter.id]);
    vault.config.search.stemming = false;
    expect(ids("routing")).toEqual([note.frontmatter.id]);
    expect(ids("rout")).toEqual([]);
    vault.config.search.stemming = true;
    expect(ids("rout")).toEqual([note.frontmatter.id]);
  });

  it("empty query returns []", () => {
    const vault = makeTempVault();
    addMemory(vault, { title: "Anything", tier: "working", body: "some body" });
    buildIndex(vault);
    expect(search(vault, "")).toEqual([]);
    // A query of only stopwords/short tokens also tokenizes to nothing.
    expect(search(vault, "the a an")).toEqual([]);
  });
});
