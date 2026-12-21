/**
 * Consolidation — the offline pass that turns experience into knowledge.
 *
 * Aged, reinforced episodic memories that talk about the same things are
 * clustered by token overlap and synthesized into a single durable *semantic*
 * memory, the way sleep consolidates the day's episodes into lasting knowledge.
 * The sources are marked `consolidated` (kept, not deleted — the trail remains).
 *
 * Promotion past semantic (→ procedural, i.e. an operating rule) is deliberately
 * human-gated; see `engram promote`.
 */

import { createHash } from "node:crypto";
import { elapsedDays, today } from "./dates.js";
import { porterStem } from "./stemmer.js";
import { jaccard, tokenSet, tokenize } from "./tokens.js";
import { addMemory, appendRun, listMemories, updateMemory } from "./vault.js";
import type {
  ConsolidationCluster,
  ConsolidationRunSummary,
  Memory,
  MemoryLink,
  Vault,
} from "./types.js";

interface Candidate {
  memory: Memory;
  tokens: Set<string>;
  /** Analyzed token → original word, so cluster labels stay readable when stemming is on. */
  labels: Map<string, string>;
}

type Audience = Pick<Memory["frontmatter"], "scope" | "visibility">;

interface Cluster {
  audience: Audience;
  tokens: Set<string>;
  members: Candidate[];
}

function eligible(vault: Vault, now: Date, memories: Memory[]): Candidate[] {
  const c = vault.config.consolidation;
  return memories
    .filter((m) => {
      const fm = m.frontmatter;
      return (
        fm.tier === "episodic" &&
        fm.status === "active" &&
        // Consolidation produces a durable note, not a replacement for a
        // time-bounded fact. Leave dated observations available on their own.
        !fm.valid_until &&
        fm.strength >= c.minStrength &&
        elapsedDays(fm.created, now) >= c.minAgeDays
      );
    })
    .map((memory) => {
      const text = `${memory.frontmatter.title} ${memory.frontmatter.summary} ${memory.body}`;
      const stem = vault.config.search.stemming;
      const labels = new Map<string, string>();
      for (const word of tokenize(text)) {
        const key = stem && /[a-z]/.test(word) ? porterStem(word) : word;
        if (!labels.has(key)) labels.set(key, word);
      }
      return { memory, tokens: tokenSet(text, 80, stem), labels };
    });
}

/** Greedy single-pass clustering by Jaccard similarity. */
function cluster(candidates: Candidate[], threshold: number): Cluster[] {
  const clusters: Cluster[] = [];
  for (const cand of candidates) {
    const { scope, visibility } = cand.memory.frontmatter;
    let target = clusters.find((cl) =>
      cl.audience.scope === scope && cl.audience.visibility === visibility &&
      jaccard(cl.tokens, cand.tokens) >= threshold
    );
    if (!target) {
      target = { audience: { scope, visibility }, tokens: new Set(cand.tokens), members: [] };
      clusters.push(target);
    }
    target.members.push(cand);
    for (const t of cand.tokens) target.tokens.add(t);
  }
  return clusters;
}

function sharedTokens(cl: Cluster): string[] {
  const counts = new Map<string, number>();
  for (const member of cl.members) {
    for (const t of member.tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => cl.members.find((m) => m.labels.has(t))?.labels.get(t) ?? t)
    .slice(0, 6);
}

function synthesizeBody(cl: Cluster): string {
  const bullets = cl.members.map((m) => {
    const fm = m.memory.frontmatter;
    const line = fm.summary || m.memory.body.split("\n").find((l) => l.trim())?.trim() || fm.title;
    return `- ${line.slice(0, 180)}`;
  });
  return [
    "## Durable observations",
    "",
    ...bullets,
    "",
    "## Sources",
    "",
    `${cl.members.length} episodic memories were consolidated into this entry.`,
    "",
  ].join("\n");
}

export class StaleConsolidationPreviewError extends Error {
  constructor() {
    super("Consolidation changed since the dry run. Preview again before applying.");
  }
}

export class AmbiguousConsolidationError extends Error {
  constructor() {
    super("Cannot consolidate a selected source with a duplicate memory ID. Run engram doctor. Nothing written.");
  }
}

/**
 * Run consolidation. Dry-run by default (returns the planned clusters). With
 * `apply`, writes one semantic memory per kept cluster and marks sources
 * `consolidated`.
 */
export function runConsolidation(
  vault: Vault,
  options: { apply?: boolean; review?: boolean; expectedReview?: string } = {},
  now: Date = new Date(),
): ConsolidationRunSummary {
  const apply = options.apply ?? false;
  const c = vault.config.consolidation;
  const memories = listMemories(vault);
  const candidates = eligible(vault, now, memories);
  const kept = cluster(candidates, c.clusterThreshold)
    .filter((cl) => cl.members.length >= c.minClusterSize)
    .slice(0, c.maxPerRun);

  // Clustering works on files, but semantic links and updates identify
  // sources by ID. Validate every kept cluster against the entire vault
  // before writing the first one; a duplicate may be outside eligibility.
  const selectedIds = new Set(kept.flatMap(cl => cl.members.map(m => m.memory.frontmatter.id)));
  const seen = new Set<string>();
  for (const { frontmatter: { id } } of memories) {
    if (!selectedIds.has(id)) continue;
    if (seen.has(id)) throw new AmbiguousConsolidationError();
    seen.add(id);
  }

  const plan = kept.map(cl => {
    const shared = sharedTokens(cl);
    return {
      cl, shared, title: `Consolidated: ${shared.slice(0, 3).join(" ") || today(now)}`,
      body: synthesizeBody(cl),
    };
  });
  let review: string | undefined;
  if (options.review || options.expectedReview !== undefined) {
    // Compare the selected, ordered sources and actual synthesis, not just
    // counts or IDs. This is an optimistic review check, not a file lock.
    const reviewed = plan.map(({ cl, shared, title, body }) => ({
      sources: cl.members.map(({ memory: { path, frontmatter, body: sourceBody } }) => ({
        path, frontmatter, body: sourceBody,
      })),
      shared, title, body, audience: cl.audience,
    }));
    review = createHash("sha256").update("engram-consolidation-preview/v1\n")
      .update(JSON.stringify(reviewed)).digest("hex");
    if (apply && options.expectedReview !== review) throw new StaleConsolidationPreviewError();
  }

  const clusters: ConsolidationCluster[] = [];
  let written = 0;

  for (const { cl, shared, title, body } of plan) {
    const sourceIds = cl.members.map((m) => m.memory.frontmatter.id);
    const summary: ConsolidationCluster = { sharedTokens: shared, sourceIds };

    if (apply) {
      const links: MemoryLink[] = sourceIds.map((to) => ({ to, rel: "informed_by" }));
      const semantic = addMemory(vault, {
        title,
        tier: "semantic",
        ...cl.audience,
        type: "observation",
        confidence: "medium",
        importance: 6,
        tags: ["consolidation", ...shared.slice(0, 3)],
        links,
        summary: `Consolidated ${cl.members.length} reinforced episodic memories.`,
        body,
      });
      for (const id of sourceIds) {
        updateMemory(vault, id, (m) => {
          m.frontmatter.status = "consolidated";
        });
      }
      summary.writtenPath = semantic.path;
      written += 1;
    }
    clusters.push(summary);
  }

  if (apply && written > 0) {
    appendRun(vault, {
      kind: "consolidate",
      at: now.toISOString(),
      detail: { eligible: candidates.length, written, clusters: clusters.map((c2) => c2.sourceIds.length) },
    });
  }

  return {
    eligible: candidates.length, clusters, written, applied: apply,
    ...(!apply && review !== undefined ? { review } : {}),
  };
}
