/**
 * Vault store — an in-process cache of parsed memories.
 *
 * v0.1 re-read and re-parsed every `.md` on every call to `listMemories`, which
 * sat under search, recall, stats, graph, decay, consolidation, doctor, and
 * `getMemory` (an O(N) scan by id). This module loads the vault once per process
 * and serves `Map<id>` / `Map<path>` lookups from memory; our own writes update
 * the cache in place via `putMemory`, so nothing re-reads disk in steady state.
 *
 * Freshness model: the cache is loaded once and trusted for the life of the
 * process. A CLI command is one process, so it always reflects disk at start. A
 * long-running host (the panel server) calls `refreshStore` to pick up external
 * edits — that does a cheap `stat` sweep and re-parses files whose metadata
 * changed, including replacements that preserve modification time. `invalidateStore` drops the cache entirely (tests).
 */

import { isUtf8 } from "node:buffer";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { parseFrontmatterWithIdProvenance } from "./frontmatter.js";
import type { Memory } from "./types.js";
import { TIERS } from "./types.js";

interface FileStamp {
  signature: string;
  mtime: number;
}

function fileStamp(path: string): FileStamp {
  const info = statSync(path, { bigint: true });
  return {
    signature: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    mtime: Number(info.mtimeNs) / 1e6,
  };
}

interface StoreEntry {
  loaded: boolean;
  memories: Memory[];
  byId: Map<string, Memory>;
  byPath: Map<string, Memory>;
  stamps: Map<string, FileStamp>; // absPath -> observed filesystem metadata
}

const cache = new Map<string, StoreEntry>();
// Keep read-time ID provenance out of public Memory objects and JSON.
const temporaryIds = new WeakSet<Memory>();
// YAML numbers can already be rounded when the ID is coerced to a string.
const unsafeNumericIds = new WeakSet<Memory>();
// Normal reads stay tolerant, but portable export must not silently replace invalid bytes.
const invalidUtf8Sources = new WeakSet<Memory>();

export function hasInvalidUtf8Source(memory: Memory): boolean {
  return invalidUtf8Sources.has(memory);
}

export function hasTemporaryId(memory: Memory): boolean {
  return temporaryIds.has(memory);
}

export function hasUnsafeNumericSourceId(memory: Memory): boolean {
  return unsafeNumericIds.has(memory);
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

type ScanFailure = (path: string, kind: "directory" | "note") => void;

function walkMarkdown(dir: string, onFailure?: ScanFailure): string[] {
  if (!onFailure && !existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!onFailure) throw error;
    // Vaults may legitimately lack an empty tier directory.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onFailure(dir, "directory");
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdown(full, onFailure));
    else if (entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

export function readMemoryFile(root: string, absPath: string): Memory {
  const bytes = readFileSync(absPath);
  const raw = bytes.toString("utf8"); // Preserve BOM and normal tolerant read semantics.
  const { frontmatter, body, hasExplicitId, hasUnsafeNumericId } = parseFrontmatterWithIdProvenance(raw, basename(absPath, ".md"));
  const memory = { frontmatter, body, absPath, path: toPosix(relative(root, absPath)) };
  if (!hasExplicitId) temporaryIds.add(memory);
  if (hasUnsafeNumericId) unsafeNumericIds.add(memory);
  if (!isUtf8(bytes)) invalidUtf8Sources.add(memory);
  return memory;
}

/** Inspect a fresh snapshot for doctor without updating or weakening the store. */
export function inspectMemoryFiles(root: string, onFailure: ScanFailure): { checked: number; memories: Memory[] } {
  const fail: ScanFailure = (absolute, kind) => onFailure(toPosix(relative(root, absolute)), kind);
  const memories: Memory[] = [];
  let checked = 0;
  for (const tier of TIERS) {
    for (const absolute of walkMarkdown(join(root, tier), fail)) {
      checked++;
      try {
        memories.push(readMemoryFile(root, absolute));
      } catch {
        fail(absolute, "note");
      }
    }
  }
  return { checked, memories };
}

function rebuildIndexes(entry: StoreEntry): void {
  entry.byId = new Map();
  entry.byPath = new Map();
  for (const m of entry.memories) {
    entry.byId.set(m.frontmatter.id, m);
    entry.byPath.set(m.path, m);
  }
}

function emptyEntry(): StoreEntry {
  return { loaded: false, memories: [], byId: new Map(), byPath: new Map(), stamps: new Map() };
}

/**
 * Scan the filesystem and reconcile the cache: reuse memories whose metadata is
 * unchanged, re-parse the rest, drop deleted ones. This is the only place that
 * touches disk for reads.
 */
function scan(root: string, entry: StoreEntry): void {
  const current = new Map<string, FileStamp>();
  for (const tier of TIERS) {
    for (const abs of walkMarkdown(join(root, tier))) {
      current.set(abs, fileStamp(abs));
    }
  }
  const prevByAbs = new Map(entry.memories.map((m) => [m.absPath, m]));
  const memories: Memory[] = [];
  for (const [abs, stamp] of current) {
    const reusable = entry.stamps.get(abs)?.signature === stamp.signature ? prevByAbs.get(abs) : undefined;
    memories.push(reusable ?? readMemoryFile(root, abs));
  }
  entry.memories = memories;
  entry.stamps = current;
  entry.loaded = true;
  rebuildIndexes(entry);
}

function getEntry(root: string): StoreEntry {
  let entry = cache.get(root);
  if (!entry) {
    entry = emptyEntry();
    cache.set(root, entry);
  }
  if (!entry.loaded) scan(root, entry);
  return entry;
}

/** Re-scan disk for external edits (for long-running hosts). */
export function refreshStore(root: string): void {
  const entry = cache.get(root) ?? emptyEntry();
  cache.set(root, entry);
  scan(root, entry);
}

export function storeMemories(root: string): Memory[] {
  return getEntry(root).memories;
}

export function storeGet(root: string, idOrPath: string): Memory | null {
  const entry = getEntry(root);
  return entry.byId.get(idOrPath) ?? entry.byPath.get(toPosix(idOrPath)) ?? null;
}

/** Update the cache after a memory file has been written to disk. */
export function putMemory(root: string, memory: Memory): void {
  temporaryIds.delete(memory); // The ID is now written in frontmatter.
  unsafeNumericIds.delete(memory); // Canonical writer records the ID as a string.
  invalidUtf8Sources.delete(memory); // writeMemory persisted fresh UTF-8 bytes.
  const entry = cache.get(root);
  if (!entry || !entry.loaded) return; // next load will pick it up
  const existing = entry.byId.get(memory.frontmatter.id);
  if (existing) {
    const idx = entry.memories.indexOf(existing);
    if (idx >= 0) entry.memories[idx] = memory;
    else entry.memories.push(memory);
  } else {
    entry.memories.push(memory);
  }
  entry.byId.set(memory.frontmatter.id, memory);
  entry.byPath.set(memory.path, memory);
  if (existsSync(memory.absPath)) entry.stamps.set(memory.absPath, fileStamp(memory.absPath));
}

/** Map of memory id to file metadata for lexical index reconciliation. */
export function storeSignature(root: string): Map<string, FileStamp | undefined> {
  const entry = getEntry(root);
  return new Map(entry.memories.map(m => [m.frontmatter.id, entry.stamps.get(m.absPath)]));
}

/** Drop the cache for a vault (or all vaults). Mainly for tests. */
export function invalidateStore(root?: string): void {
  if (root) cache.delete(root);
  else cache.clear();
}
