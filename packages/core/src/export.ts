/**
 * Portable export/import — the no-lock-in story.
 *
 * Engram's memory is plain markdown you can `git clone`, diff, and merge, which
 * the database-locked memory services (Mem0, Letta, Zep) structurally cannot
 * offer. Export/import to a flat JSON-Lines bundle makes that explicit: move a
 * memory set between vaults, machines, or agents — or migrate in from another
 * tool — with one portable file. Each line is one memory: its frontmatter fields
 * plus `body`.
 */

import { createHash, randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { quotePath } from "./doctor.js";
import { asId, coerceFrontmatter, serialize } from "./frontmatter.js";
import {
  hasInvalidUtf8Source, hasTemporaryId, hasUnsafeNumericSourceId, putMemory, refreshStore,
} from "./store.js";
import { getMemory, listMemories, slugify } from "./vault.js";
import type { Memory, Vault } from "./types.js";

/** Imports use IDs as a component of filenames on all supported platforms. */
function hasUnsupportedIdCharacters(id: string): boolean {
  return /[<>:"/\\|?*\u0000-\u001f]/u.test(id);
}

// JSON/YAML escape syntax can carry lone UTF-16 surrogates even when the
// source bytes are valid UTF-8. Reject only strings we would persist.
function hasInvalidUnicode(value: unknown): boolean {
  if (typeof value === "string") return /[\uD800-\uDFFF]/u.test(value);
  if (value && typeof value === "object") return Object.values(value).some(hasInvalidUnicode);
  return false;
}

// Keep the existing portable stem budget and room for collision suffixes.
const IMPORT_STEM_BYTES = 222;

function importStem(title: string, id: string): string {
  const slug = slugify(title);
  const stem = `${slug}-${id}`;
  if (Buffer.byteLength(stem, "utf8") <= IMPORT_STEM_BYTES) return stem;
  // Only the filename is shortened. IDs remain exact merge keys and link targets.
  return `${slug}-${createHash("sha256").update(id).digest("hex")}`;
}

function checkImportPath<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") {
      throw new SyntaxError("Cannot import: destination path is too long. Try a vault in a shorter directory path.");
    }
    throw error;
  }
}

/** Export every memory as JSON-Lines (one self-contained memory per line). */
export function exportJsonl(vault: Vault): string {
  const memories = listMemories(vault);
  const ids = new Set<string>();
  for (const memory of memories) {
    const { frontmatter: { id }, path } = memory;
    if (hasInvalidUtf8Source(memory)) {
      throw new SyntaxError(
        `Cannot export: memory in ${quotePath(path)} is not valid UTF-8. ` +
          "Repair the source note with the correct encoding before retrying.",
      );
    }
    if (hasUnsafeNumericSourceId(memory)) {
      throw new SyntaxError(
        `Cannot export: memory ID in ${quotePath(path)} was read as a number outside the safe-integer range or as a non-integer. ` +
          "Check the original ID and quote it as a string in frontmatter before retrying.",
      );
    }
    if (hasTemporaryId(memory)) {
      throw new SyntaxError(
        `Cannot export: memory in ${quotePath(path)} has no usable explicit ID. ` +
          "Assign a stable ID in its frontmatter and check links before retrying.",
      );
    }
    if (hasUnsupportedIdCharacters(id)) {
      throw new SyntaxError(
        `Cannot export: memory ID in ${JSON.stringify(path)} contains characters that import cannot use in a filename. ` +
          "Assign a portable ID and check links before retrying.",
      );
    }
    if (hasInvalidUnicode(memory.frontmatter) || hasInvalidUnicode(memory.body)) {
      throw new SyntaxError(
        `Cannot export: memory in ${quotePath(path)} contains an unpaired Unicode surrogate. ` +
          "Correct its text before retrying.",
      );
    }
    // Import skips repeated IDs. Never emit a bundle that would drop a note.
    if (ids.has(id)) {
      throw new SyntaxError(
        "Cannot export: duplicate memory ID. Run 'engram doctor' on this vault and assign unique IDs before retrying.",
      );
    }
    ids.add(id);
  }

  // Import generates filenames and may reuse an existing ID at a different
  // path. Only rewrite exact path references with an unambiguous merge key.
  return memories
    .map(({ frontmatter, body }) => {
      const links = frontmatter.links.map((link) => {
        if (ids.has(link.to)) return link; // IDs take precedence over paths.
        const target = getMemory(vault, link.to);
        if (!target || target.path !== link.to) return link;
        return { ...link, to: target.frontmatter.id };
      });
      return JSON.stringify({ ...frontmatter, links, body });
    })
    .join("\n");
}

export interface ImportResult {
  imported: number;
  skipped: number;
}

export interface ImportCounts extends ImportResult {
  skippedExisting: number;
  skippedRepeated: number;
  generatedIds: number;
  suffixedPaths: number;
}

/** A failed apply stops without hiding the known publication count. */
export class ImportWriteError extends Error {
  constructor(
    readonly phase: "stage" | "publish",
    readonly published: number,
    readonly planned: number,
    generatedIds: number,
    cleanupFailed: boolean,
  ) {
    const count = `${published} of ${planned} planned notes published.`;
    const next = phase === "stage"
      ? "Check vault storage and retry."
      : published && generatedIds
        ? "This bundle can generate IDs. Inspect the saved notes before retrying to avoid duplicates."
        : "Check the destination and vault storage before retrying.";
    super(`Import ${phase} failed: ${count} ${next}` +
      (cleanupFailed ? " Some temporary files could not be removed." : ""));
  }
}

const pathKey = (path: string) => path.normalize().toLowerCase();

function publishImport(vault: Vault, pending: ReadonlyMap<string, Memory>, generatedIds: number): void {
  if (!pending.size) return;
  const staged: { memory: Memory; temp: string; published: boolean }[] = [];
  let phase: "stage" | "publish" = "stage";
  let published = 0;
  let failed = false;
  let cleanupFailed = false;
  try {
    for (const memory of pending.values()) {
      const directory = dirname(memory.absPath);
      mkdirSync(directory, { recursive: true });
      // Hidden and not Markdown; scanner ignores it even before cleanup.
      // Exclusive creation proves ownership before tracking it for deletion.
      const temp = join(directory, `.engram-import-${randomBytes(8).toString("hex")}.tmp`);
      const fd = openSync(temp, "wx");
      staged.push({ memory, temp, published: false });
      try {
        writeFileSync(fd, serialize(memory), "utf8");
      } finally {
        closeSync(fd);
      }
    }
    phase = "publish";
    // Catch changes since the planned listing before publishing the first
    // note. Compare IDs and portable paths without widening the write scope.
    refreshStore(vault.root);
    const existing = new Set(listMemories(vault).map(memory => pathKey(memory.path)));
    for (const { memory } of staged) {
      if (getMemory(vault, memory.frontmatter.id) || existing.has(pathKey(memory.path)) ||
          lstatSync(memory.absPath, { throwIfNoEntry: false })) {
        throw new Error("Import destination changed while staging");
      }
    }
    for (const entry of staged) {
      const { memory, temp } = entry;
      // Check right before rename for newly arrived exact entries too.
      // This is not an exclusive lock against independent writers.
      if (lstatSync(memory.absPath, { throwIfNoEntry: false })) {
        throw new Error("Import destination changed before publication");
      }
      renameSync(temp, memory.absPath);
      entry.published = true;
      published++;
      putMemory(vault.root, memory);
    }
  } catch {
    failed = true;
  } finally {
    for (const entry of staged) {
      if (entry.published) continue;
      try {
        unlinkSync(entry.temp);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") cleanupFailed = true;
      }
    }
  }
  if (failed) throw new ImportWriteError(phase, published, pending.size, generatedIds, cleanupFailed);
}

interface ImportOptions {
  dryRun?: boolean;
  requireIds?: boolean;
}

/**
 * Import memories from a JSON-Lines bundle, preserving ids and all frontmatter.
 * Check the entire bundle before writing. A dry run returns the same counts
 * without changing the vault. Existing and repeated ids are skipped.
 */
export function importJsonl(vault: Vault, jsonl: string, options: ImportOptions & { withCounts: true }): ImportCounts;
export function importJsonl(vault: Vault, jsonl: string, options?: ImportOptions): ImportResult;
export function importJsonl(
  vault: Vault, jsonl: string, options: ImportOptions & { withCounts?: boolean } = {},
): ImportResult | ImportCounts {
  const pending = new Map<string, Memory>();
  const reserved = new Set(listMemories(vault).map(memory => pathKey(memory.path)));
  const sourceIds = new Set<string>();
  let skippedExisting = 0;
  let skippedRepeated = 0;
  let generatedIds = 0;
  let suffixedPaths = 0;
  for (const [index, line] of jsonl.split("\n").entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new SyntaxError(`Invalid JSON on line ${index + 1}.`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SyntaxError(`Expected a memory object on line ${index + 1}.`);
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.body !== undefined && typeof obj.body !== "string") {
      throw new SyntaxError(`Expected a string body on line ${index + 1}.`);
    }
    if (options.requireIds && obj.id === undefined) {
      throw new SyntaxError(`Missing memory id on line ${index + 1}; --require-ids does not generate IDs.`);
    }
    // JSON numbers may already have lost precision before becoming merge
    // keys. Reject unsafe parsed numbers instead of merging distinct IDs.
    if (typeof obj.id === "number" && !Number.isSafeInteger(obj.id)) {
      throw new SyntaxError(`Invalid memory id on line ${index + 1}: use a quoted string instead of a non-safe integer. No notes imported.`);
    }
    // Only an omitted merge key should receive a fresh ID on every import.
    if (obj.id !== undefined && asId(obj.id) === null) {
      throw new SyntaxError(`Invalid memory id on line ${index + 1}. Expected a non-blank string or safe integer.`);
    }
    const body = obj.body ?? "";
    const frontmatter = coerceFrontmatter(obj, typeof obj.title === "string" ? obj.title : "imported");
    if (hasInvalidUnicode(frontmatter) || hasInvalidUnicode(body)) {
      throw new SyntaxError(`Invalid Unicode on line ${index + 1}: unpaired surrogate. No notes imported.`);
    }
    // Imported IDs become part of a filename on each supported OS.
    if (hasUnsupportedIdCharacters(frontmatter.id)) {
      throw new SyntaxError(`Invalid memory id on line ${index + 1}.`);
    }
    if (sourceIds.has(frontmatter.id)) {
      skippedRepeated += 1;
      continue;
    }
    sourceIds.add(frontmatter.id);
    if (getMemory(vault, frontmatter.id)) {
      skippedExisting += 1;
      continue;
    }
    // Distinct title/ID splits can produce the same filename. Reserve paths
    // portably within the batch and respect even unindexed entries on disk.
    const stem = `${frontmatter.tier}/${importStem(frontmatter.title, frontmatter.id)}`;
    let rel = `${stem}.md`;
    let suffix = 2;
    while (reserved.has(pathKey(rel)) ||
      checkImportPath(() => lstatSync(join(vault.root, rel), { throwIfNoEntry: false }))) {
      rel = `${stem}-${suffix++}.md`;
    }
    if (obj.id === undefined) generatedIds += 1;
    if (suffix !== 2) suffixedPaths += 1;
    reserved.add(pathKey(rel));
    pending.set(frontmatter.id, { frontmatter, body, path: rel, absPath: join(vault.root, rel) });
  }
  if (!options.dryRun) publishImport(vault, pending, generatedIds);
  const result = { imported: pending.size, skipped: skippedExisting + skippedRepeated };
  if (!options.withCounts) return result;
  return { ...result, skippedExisting, skippedRepeated, generatedIds, suffixedPaths };
}
