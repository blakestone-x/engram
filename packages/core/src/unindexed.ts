/** Opt-in recovery check. Never load these files into the memory store. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import type { DoctorIssue, DoctorReport } from "./doctor.js";
import { asId } from "./frontmatter.js";
import { TIERS, type Vault } from "./types.js";

const isTier = (value: unknown) => TIERS.some((tier) => tier === value);

function quotePath(path: string): string {
  return JSON.stringify(path).replace(/[\u007f-\u009f\u2028\u2029]/g,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

function explicitId(raw: string, indexed: boolean): string | null {
  // Normal parsing generates missing IDs and replaces unknown tiers with working.
  // Inspect only explicit YAML instead, without printing parser diagnostics.
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw)?.[1];
  if (!header) return null;
  const doc = YAML.parseDocument(header);
  if (doc.errors.length || !YAML.isMap(doc.contents)) return null;
  if (!indexed) {
    const title = doc.get("title");
    const tier = doc.get("tier");
    if (typeof title !== "string" || !title.trim()) return null;
    if (typeof tier !== "string" || !tier.trim() || isTier(tier)) return null;
  }
  return asId(doc.get("id"));
}

export function checkUnindexed(vault: Vault): DoctorReport {
  const indexed = new Map<string, string[]>();
  const candidates = new Map<string, string[]>();
  const issues: DoctorIssue[] = [];
  let checked = 0;

  function walk(dir: string) {
    const entries = readdirSync(join(vault.root, dir), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      try {
        if (entry.isDirectory()) {
          walk(path);
        } else if (entry.isFile() && path.endsWith(".md")) {
          checked++;
          const inTier = isTier(path.split("/")[0]);
          const id = explicitId(readFileSync(join(vault.root, path), "utf8"), inTier);
          if (!id) continue;
          const groups = inTier ? indexed : candidates;
          const group = groups.get(id) ?? [];
          group.push(path);
          groups.set(id, group);
        }
      } catch {
        issues.push({ level: "error", memory: quotePath(path), message: "could not inspect path" });
      }
    }
  }

  try {
    walk("");
  } catch {
    issues.push({ level: "error", memory: ".", message: "could not inspect vault root" });
  }
  for (const [id, paths] of candidates) {
    const existing = indexed.get(id);
    const conflicts = [];
    if (existing) conflicts.push(`duplicate ID with note in a tier folder: ${existing.map(quotePath).join(", ")}`);
    if (paths.length > 1) conflicts.push("duplicate ID among these candidates");
    issues.push({
      level: "error", memory: paths.map(quotePath).join(", "),
      message: ["unindexed: unknown tier outside tier folders", ...conflicts].join("; "),
    });
  }
  return { checked, issues, ok: issues.length === 0 };
}
