/**
 * Integrity checks. `engram doctor` runs these and exits non-zero on any error,
 * so it can guard a CI pipeline. Warnings (e.g. unknown type) do not fail.
 */

import { inspectMemoryFiles } from "./store.js";
import type { Vault } from "./types.js";
import { TIERS } from "./types.js";

export type IssueLevel = "error" | "warn";

export interface DoctorIssue {
  level: IssueLevel;
  memory: string; // id or path
  message: string;
}

export interface DoctorReport {
  checked: number;
  issues: DoctorIssue[];
  ok: boolean; // no errors
}

export function quotePath(path: string): string {
  return JSON.stringify(path).replace(/[\u007f-\u009f\u2028\u2029]/g,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function doctor(vault: Vault): DoctorReport {
  const issues: DoctorIssue[] = [];
  const { checked, memories } = inspectMemoryFiles(vault.root, (path, kind) => {
    issues.push({
      level: "error",
      memory: quotePath(path),
      message: kind === "note" ? "could not read or parse note" : "could not scan directory",
    });
  });
  const ids = new Set(memories.map((m) => m.frontmatter.id));
  const paths = new Set(memories.map((m) => m.path));
  const seenIds = new Map<string, string>();

  for (const m of memories) {
    const fm = m.frontmatter;
    const ref = fm.id || m.path;

    // Duplicate ids.
    const prior = seenIds.get(fm.id);
    if (prior) {
      issues.push({
        level: "error",
        memory: ref,
        message: `duplicate id on ${quotePath(m.path)}, also on ${quotePath(prior)}`,
      });
    } else {
      seenIds.set(fm.id, m.path);
    }

    // Missing essentials.
    if (!fm.title) issues.push({ level: "error", memory: ref, message: "missing title" });
    if (!fm.summary) issues.push({ level: "warn", memory: ref, message: "missing summary" });

    // Tier directory vs frontmatter tier.
    const topDir = m.path.split("/")[0];
    if (topDir && TIERS.includes(topDir as never) && topDir !== fm.tier) {
      issues.push({ level: "warn", memory: ref, message: `lives in ${topDir}/ but tier is ${fm.tier}` });
    }

    // Unknown type.
    if (!vault.config.types.includes(fm.type)) {
      issues.push({ level: "warn", memory: ref, message: `unknown type "${fm.type}"` });
    }

    // Broken links.
    for (const link of fm.links) {
      if (!ids.has(link.to) && !paths.has(link.to)) {
        issues.push({ level: "error", memory: ref, message: `broken link → ${link.to}` });
      }
    }

    // importance bounds.
    if (fm.importance < 1 || fm.importance > 10) {
      issues.push({ level: "error", memory: ref, message: `importance ${fm.importance} out of range 1-10` });
    }
  }

  const ok = !issues.some((i) => i.level === "error");
  return { checked, issues, ok };
}
