import { afterEach, describe, expect, it } from "vitest";
import { runConsolidation, StaleConsolidationPreviewError } from "./consolidate.js";
import { addMemory, listMemories, writeMemory } from "./vault.js";
import { cleanupTempDirs, makeTempVault } from "./_testutil.js";
import type { Frontmatter, Vault } from "./types.js";

afterEach(cleanupTempDirs);

const CREATED = "2026-01-01";

/** Seed N episodic memories sharing tokens, aged + reinforced enough to be eligible. */
function seedCluster(vault: Vault, n: number, audience: Pick<Frontmatter, "scope" | "visibility"> = {}) {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const m = addMemory(vault, {
      title: `Routing failover incident ${i}`,
      ...audience,
      tier: "episodic",
      type: "observation",
      summary: "routing failover timeout incident on the dispatch gateway",
      body: "The routing gateway failover triggered a timeout during dispatch incident handling.",
    });
    // Make it old + reinforced (strength >= minStrength).
    m.frontmatter.created = CREATED;
    m.frontmatter.last_reinforced = CREATED;
    m.frontmatter.strength = 3;
    writeMemory(vault, m);
    ids.push(m.frontmatter.id);
  }
  return ids;
}

/** A date `days` after CREATED. */
function nowAfter(days: number): Date {
  return new Date(new Date(`${CREATED}T00:00:00Z`).getTime() + days * 86_400_000);
}

describe("runConsolidation", () => {
  it("dry-run returns >=1 cluster and writes nothing", () => {
    const vault = makeTempVault();
    seedCluster(vault, 3);
    const now = nowAfter(60); // past minAgeDays (14)
    const summary = runConsolidation(vault, {}, now);
    expect(summary.applied).toBe(false);
    expect(summary.written).toBe(0);
    expect(summary.clusters.length).toBeGreaterThanOrEqual(1);
    expect(summary.clusters[0].sourceIds.length).toBeGreaterThanOrEqual(3);
  });

  it("requires a current review before writing any guarded consolidation", () => {
    const vault = makeTempVault();
    const ids = seedCluster(vault, 3);
    const now = nowAfter(60);
    const preview = runConsolidation(vault, { review: true }, now);
    expect(preview.review).toMatch(/^[0-9a-f]{64}$/);
    expect(runConsolidation(vault, { review: true }, now).review).toBe(preview.review);
    expect(runConsolidation(vault, {}, now)).not.toHaveProperty("review");
    expect(() => runConsolidation(vault, { apply: true, review: true }, now))
      .toThrow(StaleConsolidationPreviewError);
    const source = listMemories(vault).find(note => note.frontmatter.id === ids[0]);
    expect(source).toBeDefined();
    if (!source) throw new Error("missing fixture source");
    source.frontmatter.summary += " revised";
    writeMemory(vault, source);
    const fresh = runConsolidation(vault, { review: true }, now);
    expect(fresh.clusters[0]?.sourceIds).toEqual(preview.clusters[0]?.sourceIds);
    expect(fresh.review).not.toBe(preview.review);
    expect(() => runConsolidation(vault, { apply: true, expectedReview: preview.review }, now))
      .toThrow(StaleConsolidationPreviewError);
    expect(listMemories(vault).filter(note => note.frontmatter.status === "active")).toHaveLength(3);
    expect(runConsolidation(vault, { apply: true, expectedReview: fresh.review }, now).written).toBe(1);
    expect(listMemories(vault).find(note => note.frontmatter.tier === "semantic")?.body)
      .toContain("revised");
  });

  it("--apply writes a semantic memory and flips sources to consolidated", () => {
    const vault = makeTempVault();
    const ids = seedCluster(vault, 3);
    const now = nowAfter(60);
    const summary = runConsolidation(vault, { apply: true }, now);

    expect(summary.applied).toBe(true);
    expect(summary.written).toBe(1);
    expect(summary.clusters[0].writtenPath).toMatch(/^semantic\//);

    const all = listMemories(vault);
    const semantic = all.filter((m) => m.frontmatter.tier === "semantic");
    expect(semantic).toHaveLength(1);
    // The written semantic links back to all sources.
    expect(semantic[0].frontmatter.links.map((l) => l.to).sort()).toEqual([...ids].sort());

    const byId = new Map(all.map((m) => [m.frontmatter.id, m]));
    for (const id of ids) {
      expect(byId.get(id)?.frontmatter.status).toBe("consolidated");
    }
  });

  it("only consolidates sources with the same namespace and visibility", () => {
    const vault = makeTempVault();
    const privateIds = seedCluster(vault, 3, { scope: "alpha", visibility: "private" });
    const globalIds = seedCluster(vault, 3, { scope: "alpha", visibility: "global" });
    const unrelated = seedCluster(vault, 2, { scope: "beta", visibility: "private" });
    const now = nowAfter(60);
    const dryRun = runConsolidation(vault, {}, now);
    expect(dryRun.eligible).toBe(8);
    expect(dryRun.clusters).toHaveLength(2);
    const result = runConsolidation(vault, { apply: true }, now);
    expect(result.written).toBe(2);
    const notes = listMemories(vault);
    for (const [visibility, ids] of [["private", privateIds], ["global", globalIds]] as const) {
      const semantic = notes.find(m => m.frontmatter.tier === "semantic" && m.frontmatter.visibility === visibility);
      expect(semantic?.frontmatter.scope).toBe("alpha");
      expect(semantic?.frontmatter.links.map(link => link.to).sort()).toEqual([...ids].sort());
    }
    expect(notes.filter(m => unrelated.includes(m.frontmatter.id)).map(m => m.frontmatter.status))
      .toEqual(["active", "active"]);
  });

  it("leaves expired and still-valid dated observations out of durable clusters", () => {
    const vault = makeTempVault();
    const timeless = seedCluster(vault, 3);
    const timed = seedCluster(vault, 2, { scope: "temporary" });
    for (const [index, memory] of listMemories(vault).filter(m => timed.includes(m.frontmatter.id)).entries()) {
      memory.frontmatter.scope = undefined; // same scope and vocabulary as the timeless observations
      memory.frontmatter.valid_until = index === 0 ? "2026-02-01" : "2026-12-31";
      writeMemory(vault, memory);
    }
    for (const apply of [false, true]) {
      const result = runConsolidation(vault, { apply }, nowAfter(60));
      expect(result.eligible).toBe(3);
      expect(result.clusters).toHaveLength(1);
      expect([...result.clusters[0].sourceIds].sort()).toEqual([...timeless].sort());
    }
    const dated = listMemories(vault).filter(m => timed.includes(m.frontmatter.id));
    expect(dated.map(m => m.frontmatter.status)).toEqual(["active", "active"]);
    expect(dated.map(m => m.frontmatter.valid_until).sort()).toEqual(["2026-02-01", "2026-12-31"]);
  });

  it("ignores memories younger than minAgeDays", () => {
    const vault = makeTempVault();
    seedCluster(vault, 3);
    const tooSoon = nowAfter(5); // < minAgeDays (14)
    const summary = runConsolidation(vault, {}, tooSoon);
    expect(summary.eligible).toBe(0);
    expect(summary.clusters).toHaveLength(0);
  });
});
