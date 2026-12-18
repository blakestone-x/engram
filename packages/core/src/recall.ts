/**
 * Recall — the agent-facing retrieval entry point. Unlike raw search, recall
 * blends lexical relevance with how *durable* and *reinforced* a memory is, so
 * an agent gets the memories most worth acting on, not just the most lexically
 * similar. A well-retained, frequently reinforced fact outranks a fading one
 * that happens to share more words.
 */

import { isExpired, retentionFor } from "./decay.js";
import { parseCalendarDate } from "./dates.js";
import { searchCandidates } from "./search.js";
import { getMemory, reinforce } from "./vault.js";
import { inScope } from "./scope.js";
import type { SearchHit, Vault } from "./types.js";

export interface RecallHit extends SearchHit {
  retention: number;
  strength: number;
  finalScore: number;
}

export interface RecallOptions {
  tier?: SearchHit["tier"];
  /** Exact memory type, applied before ranking. */
  type?: string;
  limit?: number;
  /** Include deprecated/superseded memories (default false). */
  includeDeprecated?: boolean;
  /** Include memories whose bi-temporal validity has lapsed (default false). */
  includeExpired?: boolean;
  /** Evaluate retention/validity at this date and exclude newer notes; not a historical snapshot. */
  asOf?: Date;
  /** Restrict to a namespace: returns memories in this scope plus global/unscoped ones. */
  scope?: string;
  /** Reinforce the top results (spaced repetition) — opt-in, default false. */
  reinforce?: boolean;
  /** How many top results to reinforce when `reinforce` is set (default 3). */
  reinforceTop?: number;
}

export function recall(vault: Vault, query: string, options: RecallOptions = {}, clock: Date = new Date()): RecallHit[] {
  const now = options.asOf ?? clock;
  if (!Number.isFinite(now.getTime())) throw new RangeError("Recall requires a valid date.");
  const limit = options.limit ?? 10;
  // A high-strength note can outrank any fixed lexical shortlist. Blend
  // before pruning, then reconstruct the breakdown only for the winners.
  function breakdown(id: string, score: number) {
    const fm = getMemory(vault, id)?.frontmatter;
    if (!fm || (!options.includeDeprecated && fm.status === "deprecated")) return null;
    if (options.asOf) {
      const created = parseCalendarDate(fm.created);
      if (created && created > now) return null;
    }
    if (!options.includeExpired && isExpired(fm, now)) return null;
    if (!inScope(fm, options.scope)) return null;
    const retention = retentionFor(fm, vault.config.decay, now);
    const finalScore = score * (0.6 + 0.4 * retention) * (1 + 0.1 * fm.strength);
    return { retention, strength: fm.strength, finalScore };
  }

  const hits = searchCandidates(vault, query, {
    tier: options.tier, type: options.type, limit, includeDeprecated: options.includeDeprecated,
  }, (id, score) => breakdown(id, score)?.finalScore ?? null);
  const result = hits.map(hit => ({ ...hit, ...breakdown(hit.id, hit.score)! }));

  // Reinforce-on-recall (opt-in): each recall the agent acts on makes the memories
  // it used harder to forget — the spaced-repetition loop the decay model assumes.
  if (options.reinforce && result.length > 0) {
    const top = result.slice(0, options.reinforceTop ?? 3).map((h) => h.id);
    reinforce(vault, top, "recall");
  }

  return result;
}
