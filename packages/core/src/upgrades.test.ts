/** Tests for v0.2 upgrades: cached store, tier decay, dedup, supersession, BM25F, stemming, context. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "./config.js";
import { retentionFor } from "./decay.js";
import { estimateTokens, packContext } from "./context.js";
import { importJsonl } from "./export.js";
import { recall } from "./recall.js";
import { buildIndex, search } from "./search.js";
import { refreshStore } from "./store.js";
import { addMemory, getMemory, listMemories } from "./vault.js";
import { serializeMemory } from "./frontmatter.js";
import { cleanupTempDirs, makeFrontmatter, makeTempVault } from "./_testutil.js";

afterEach(cleanupTempDirs);

const NOW = new Date("2026-06-01T00:00:00Z");
const D30 = "2026-05-02"; // ~30 days before NOW

describe("tier-aware decay", () => {
  it("procedural retains far better than working at equal age", () => {
    const working = makeFrontmatter({ tier: "working", last_reinforced: D30, importance: 5, strength: 0 });
    const procedural = makeFrontmatter({ tier: "procedural", last_reinforced: D30, importance: 5, strength: 0 });
    const rW = retentionFor(working, DEFAULT_CONFIG.decay, NOW);
    const rP = retentionFor(procedural, DEFAULT_CONFIG.decay, NOW);
    expect(rP).toBeGreaterThan(rW);
    expect(rW).toBeLessThan(0.05); // working (stability 0.4*14=5.6d) is nearly gone at 30d
    expect(rP).toBeGreaterThan(0.7); // procedural (stability 8*14=112d) barely moved
  });
});

it("ranks by blended score before limiting and reinforces only the actual winner", () => {
  const v = makeTempVault();
  const drafts = Array.from({ length: 12 }, (_, i) => ({
    id: `draft${i}`, title: `quartz reference ${i}`, body: "draft",
  }));
  const winner = { id: "verified", title: "verified reference", body: "quartz", strength: 35 };
  importJsonl(v, [...drafts, winner].map(note => JSON.stringify(note)).join("\n"));

  const lexical = search(v, "quartz", { limit: 20 });
  expect(lexical.at(-1)?.id).toBe("verified");
  const full = recall(v, "quartz", { limit: 20 }, NOW);
  expect(full[0]?.id).toBe("verified");
  expect(full[0]?.score).toBe(lexical.at(-1)?.score);
  for (const limit of [0, 1, 2, 4]) {
    expect(recall(v, "quartz", { limit }, NOW)).toEqual(full.slice(0, limit));
  }
  expect(packContext(v, "quartz", { maxItems: 1 }).used[0]?.id).toBe("verified");
  expect(recall(v, "quartz", { limit: 1, reinforce: true }, NOW)).toEqual(full.slice(0, 1));
  expect(getMemory(v, "verified")?.frontmatter.strength).toBe(36);
  for (const draft of drafts) expect(getMemory(v, draft.id)?.frontmatter.strength).toBe(0);
});

describe("dedup on add", () => {
  it("reinforces the existing memory instead of writing a duplicate", () => {
    const v = makeTempVault();
    const a = addMemory(v, { title: "Pool size is 20", tier: "semantic", body: "We set the pool max to 20." });
    const b = addMemory(v, { title: "Pool size is 20", tier: "semantic", body: "We set the pool max to 20." });
    expect(b.frontmatter.id).toBe(a.frontmatter.id);
    expect(listMemories(v)).toHaveLength(1);
    expect(getMemory(v, a.frontmatter.id)?.frontmatter.strength).toBe(1);
  });

  it("rejects an ambiguous dedup target without reinforcing a different scope", () => {
    const v = makeTempVault();
    const input = { title: "Orchid", tier: "working" as const, scope: "garden" };
    const original = addMemory(v, input);
    const copy = { ...original.frontmatter, title: "Cactus", scope: "desert" };
    writeFileSync(join(v.root, "semantic", "copy.md"), serializeMemory(copy, ""));
    refreshStore(v.root);

    expect(() => addMemory(v, input)).toThrow(/duplicate memory ID/);
    expect(listMemories(v).map((m) => m.frontmatter.strength)).toEqual([0, 0]);

    const unrelated = { ...input, title: "Maple" };
    addMemory(v, unrelated);
    expect(addMemory(v, unrelated).frontmatter.strength).toBe(1);
  });

  it("allowDuplicate writes a second file", () => {
    const v = makeTempVault();
    addMemory(v, { title: "Same", tier: "working", body: "identical" });
    addMemory(v, { title: "Same", tier: "working", body: "identical", allowDuplicate: true });
    expect(listMemories(v)).toHaveLength(2);
  });
});

describe("supersession", () => {
  it("deprecates the superseded memory and excludes it from recall", () => {
    const v = makeTempVault();
    const old = addMemory(v, { title: "Widget price is 10", tier: "semantic", body: "Widget pricing was set to 10 dollars." });
    const fresh = addMemory(v, {
      title: "Widget price is 12",
      tier: "semantic",
      body: "Widget pricing updated to 12 dollars.",
      links: [{ to: old.frontmatter.id, rel: "supersedes" }],
    });
    const reloadedOld = getMemory(v, old.frontmatter.id);
    expect(reloadedOld?.frontmatter.status).toBe("deprecated");
    expect(reloadedOld?.frontmatter.superseded_by).toBe(fresh.frontmatter.id);

    const ids = recall(v, "widget pricing", {}, NOW).map((h) => h.id);
    expect(ids).toContain(fresh.frontmatter.id);
    expect(ids).not.toContain(old.frontmatter.id);
  });
});

describe("BM25F field weighting + stemming", () => {
  it("a title match outranks a body-only match", () => {
    const v = makeTempVault();
    const titled = addMemory(v, { title: "Kubernetes deployment", tier: "semantic", body: "notes about pods" });
    addMemory(v, { title: "Random note", tier: "semantic", body: "kubernetes kubernetes kubernetes mentioned in body only" });
    const hits = search(v, "kubernetes", { limit: 5 });
    expect(hits[0]?.id).toBe(titled.frontmatter.id);
  });

  it("stemming matches word variants", () => {
    const v = makeTempVault();
    const m = addMemory(v, { title: "Service deployment", tier: "episodic", body: "We were deploying the payment service." });
    const hits = search(v, "deploy", { limit: 5 });
    expect(hits.map((h) => h.id)).toContain(m.frontmatter.id);
  });

  it("excludes deprecated memories by default", () => {
    const v = makeTempVault();
    const m = addMemory(v, { title: "Old approach", tier: "semantic", body: "zebra zebra approach" });
    // deprecate it directly
    const mem = getMemory(v, m.frontmatter.id)!;
    mem.frontmatter.status = "deprecated";
    writeFileSync(mem.absPath, serializeMemory(mem.frontmatter, mem.body));
    refreshStore(v.root);
    expect(search(v, "zebra", {}).map((h) => h.id)).not.toContain(m.frontmatter.id);
    expect(search(v, "zebra", { includeDeprecated: true }).map((h) => h.id)).toContain(m.frontmatter.id);
  });
});

describe("incremental index self-heal", () => {
  it("finds a memory added after the index was built, without an explicit rebuild", () => {
    const v = makeTempVault();
    addMemory(v, { title: "First", tier: "working", body: "alpha content" });
    buildIndex(v);
    const added = addMemory(v, { title: "Second", tier: "working", body: "unicorn content" });
    const hits = search(v, "unicorn", { limit: 5 });
    expect(hits.map((h) => h.id)).toContain(added.frontmatter.id);
  });
});

describe("bi-temporal validity", () => {
  it("excludes expired memories from recall unless asked", () => {
    const v = makeTempVault();
    const m = addMemory(v, { title: "Temporary token", tier: "working", body: "narwhal access token", valid_until: "2026-05-01" });
    expect(recall(v, "narwhal", {}, NOW).map((h) => h.id)).not.toContain(m.frontmatter.id);
    expect(recall(v, "narwhal", { includeExpired: true }, NOW).map((h) => h.id)).toContain(m.frontmatter.id);
  });
});

describe("cached store", () => {
  it("refreshStore picks up an externally written file", () => {
    const v = makeTempVault();
    addMemory(v, { title: "One", tier: "working", body: "first" });
    expect(listMemories(v)).toHaveLength(1);
    const fm = makeFrontmatter({ id: "ext0001", title: "Two", tier: "working" });
    writeFileSync(join(v.root, "working", "ext0001.md"), serializeMemory(fm, "second"));
    expect(listMemories(v)).toHaveLength(1); // still cached
    refreshStore(v.root);
    expect(listMemories(v)).toHaveLength(2);
  });
});

describe("context packing", () => {
  it("strict mode skips an oversized first hit without changing the default", () => {
    const v = makeTempVault();
    addMemory(v, { id: "long", title: "Supernova", summary: "supernova " + "x".repeat(250), tier: "semantic" });
    addMemory(v, { id: "short", title: "Compact", body: "supernova", tier: "semantic" });
    const soft = packContext(v, "supernova", { budget: 30 });
    expect(soft.used.map((entry) => entry.id)).toEqual(["long"]);
    expect(soft.tokensEstimate).toBeGreaterThan(30);

    const pack = packContext(v, "supernova", { budget: 30, strictBudget: true });
    expect(pack.used.map((entry) => entry.id)).toEqual(["short"]);
    expect(pack.tokensEstimate).toBe(estimateTokens(pack.text));
    expect(pack.tokensEstimate).toBeLessThanOrEqual(30);
    expect(pack.dropped).toBe(1);
  });

  it("counts the full Markdown including separators, custom header and body excerpts", () => {
    const v = makeTempVault();
    addMemory(v, { title: "Plan", body: "supernova details", summary: "Research", tier: "working" });
    const opts = { strictBudget: true, includeBody: true, header: "Notes" };
    const full = packContext(v, "supernova", opts);
    expect(full.text).toContain("\n  supernova details");
    const budget = estimateTokens(full.text);
    expect(packContext(v, "supernova", { ...opts, budget }).tokensEstimate).toBe(budget);
    for (const smaller of [budget - 1, 0]) {
      expect(packContext(v, "supernova", { ...opts, budget: smaller }))
        .toEqual({ text: "", tokensEstimate: 0, used: [], dropped: 1 });
    }
    for (const invalid of [-1, 1.5, NaN, Infinity]) {
      expect(() => packContext(v, "supernova", { ...opts, budget: invalid })).toThrow(RangeError);
    }
  });

  it("produces a structured, capped block and reports dropped items", () => {
    const v = makeTempVault();
    for (let i = 0; i < 8; i += 1) {
      addMemory(v, { title: `Cache note ${i}`, tier: "semantic", body: `caching strategy detail number ${i}`, importance: 6 });
    }
    const pack = packContext(v, "caching strategy", { maxItems: 3, budget: 4000 });
    expect(pack.used.length).toBe(3);
    expect(pack.dropped).toBeGreaterThan(0);
    expect(pack.text).toContain("# Recalled memory for: caching strategy");
    expect(pack.text).toMatch(/\(id [0-9a-f]+/); // each entry carries an id
  });
});
