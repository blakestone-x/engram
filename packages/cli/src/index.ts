#!/usr/bin/env node
/**
 * Engram CLI. A thin, scriptable surface over @engram/core. Every command
 * resolves the nearest vault (walking up from the cwd) unless a directory is
 * given. Output is plain text by default and JSON with `--json` where it makes
 * sense, so the CLI composes in agent pipelines.
 */

import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { Command, Option } from "commander";
import pc from "picocolors";
import Table from "cli-table3";
import { InvalidExportDestination, writeExportFile } from "./export-file.js";
import {
  addMemory,
  addMemoryWithResult,
  AmbiguousAddError,
  AmbiguousConsolidationError,
  AmbiguousReinforceError,
  InvalidDecaySourceError,
  InvalidReinforcementSourceError,
  buildIndex,
  buildVectors,
  checkUnindexed,
  configPath,
  createServer,
  doctor,
  exportJsonl,
  findVaultRoot,
  getMemory,
  getProvider,
  importJsonl,
  ImportWriteError,
  initVault,
  listMemories,
  loadConfig,
  loadEnv,
  openVault,
  packContext,
  parseCalendarDate,
  recall,
  reinforce,
  runConsolidation,
  runDecay,
  saveConfig,
  search,
  semanticSearch,
  MEMORY_STATUSES,
  TIERS,
  updateMemory,
  vaultStats,
  type Memory,
  type Tier,
  type Vault,
} from "@engram/core";

const program = new Command();

function parseCount(option: "--limit" | "--budget") {
  return (value: string): number => {
    const count = Number(value);
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(count)) {
      return program.error(`${option} requires a non-negative decimal integer no larger than ${Number.MAX_SAFE_INTEGER}.`);
    }
    return count;
  };
}

function parseScope(value: string): string {
  const scope = value.trim();
  if (!scope) return program.error("--scope cannot be blank. Omit --scope to leave the command unscoped.");
  return scope;
}

function parseMemoryType(value: string): string {
  if (!value.trim()) return program.error("--type cannot be blank.");
  return value;
}

function parseImportance(value: string): number {
  const importance = Number(value);
  if (!/^[0-9]+$/.test(value) || importance < 1 || importance > 10) {
    return program.error("--importance requires a decimal integer from 1 to 10.");
  }
  return importance;
}

function resolveVaultDir(dir: string): string {
  if (!dir.trim()) return program.error("Vault directory cannot be blank. Omit the directory to use the default.");
  return resolve(dir);
}

function resolveVault(dir?: string, withEnv = true): Vault {
  const root = dir === undefined ? findVaultRoot() : resolveVaultDir(dir);
  if (!root) {
    console.error(pc.red("No Engram vault found. Run `engram init` here first."));
    process.exit(1);
  }
  // Load a .env (vault root, then cwd) so an embedding key need not be exported.
  if (withEnv) loadEnv(root, process.cwd());
  return openVault(root);
}

// The lookup cache holds only one file per ID. Don't silently select one copy.
function duplicateIds(memories: readonly Memory[], targets?: ReadonlySet<string>): Set<string> {
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const { frontmatter: { id } } of memories) {
    if (targets && !targets.has(id)) continue;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return duplicates;
}

function hasDuplicateTarget(vault: Vault, targets: ReadonlySet<string>): boolean {
  return duplicateIds(listMemories(vault), targets).size > 0;
}

function readStdin(): string {
  let body: string;
  try {
    body = readFileSync(0, "utf8");
  } catch {
    return program.error("Could not read --body from stdin. No memory added.");
  }
  if (!body.trim()) return program.error("--body - requires non-blank stdin. Omit --body for a title-only memory.");
  return body;
}

function pct(n: number): string {
  return `${(n * 100).toFixed(0)}%`;
}

function retentionColor(r: number): (s: string) => string {
  if (r < 0.15) return pc.red;
  if (r < 0.4) return pc.yellow;
  return pc.green;
}

program
  .name("engram")
  .description("Local-first, markdown-native memory for AI agents.")
  .version("0.3.0");

program
  .command("init")
  .argument("[dir]", "vault directory", ".")
  .description("Create a new vault (config, tier directories, a sample memory)")
  .action((dir: string) => {
    const root = resolveVaultDir(dir);
    const config = configPath(root);
    if (existsSync(config)) {
      try {
        if (!statSync(config).isFile()) throw new Error("not a file");
        loadConfig(root);
      } catch {
        return program.error("Existing vault config is invalid or unreadable; no files were changed.");
      }
      console.log(pc.dim(`Existing vault left unchanged at ${root}`));
      return;
    }
    const vault = initVault(root);
    addMemory(vault, {
      title: "Welcome to Engram",
      tier: "semantic",
      type: "note",
      importance: 9,
      tags: ["engram", "getting-started"],
      summary: "Engram stores agent memory as markdown with a forgetting curve.",
      body:
        "This is a memory. It lives as a markdown file with YAML frontmatter.\n\n" +
        "Edit it, add your own with `engram add`, search with `engram search`,\n" +
        "and reinforce the ones that matter with `engram reinforce`. Memories you\n" +
        "never touch will decay and eventually be deprecated — that is the point.",
    });
    buildIndex(vault, true);
    console.log(pc.green(`Initialized Engram vault at ${vault.root}`));
    console.log(pc.dim("Next: engram status   ·   engram add -t \"...\" --tier working   ·   engram panel"));
  });

program
  .command("add")
  .description("Add a memory")
  .requiredOption("-t, --title <title>", "non-blank memory title", (title: string) => {
    if (!title.trim()) return program.error("--title cannot be blank.");
    return title;
  })
  .addOption(new Option("--tier <tier>", "memory tier").choices(TIERS).default("working"))
  .option("--type <type>", "non-blank memory type (e.g. fact, decision, or a custom label)", parseMemoryType, "note")
  .option("-i, --importance <n>", "importance (integer 1-10)", parseImportance, 5)
  .option("--tags <tags>", "comma-separated tags")
  .option("-s, --summary <summary>", "one-line summary")
  .option("-b, --body <body>", "memory body, or '-' to read non-blank stdin")
  .option("--scope <scope>", "multi-agent namespace (agent/project/user)", parseScope)
  .option("--author <author>", "who is writing this (provenance)")
  .addOption(new Option("--visibility <v>", "multi-agent visibility").choices(["private", "shared", "global"]))
  .option("--json", "output the memory ID, relative path, and whether it was newly created")
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir);
    const body = opts.body === "-" ? readStdin() : opts.body ?? "";
    const input = {
      title: opts.title,
      tier: opts.tier as Tier,
      type: opts.type,
      importance: opts.importance,
      tags: opts.tags ? String(opts.tags).split(",").map((s: string) => s.trim()) : [],
      summary: opts.summary,
      body,
      scope: opts.scope,
      author: opts.author,
      visibility: opts.visibility,
    };
    let result;
    try {
      result = addMemoryWithResult(vault, input);
    } catch (error) {
      if (!(error instanceof AmbiguousAddError || error instanceof InvalidReinforcementSourceError)) throw error;
      return program.error(error.message);
    }
    const { memory, created } = result;
    const id = memory.frontmatter.id;
    if (opts.json) {
      console.log(JSON.stringify({ id, path: memory.path, created }));
    } else {
      console.log(pc.green(`${created ? "Added" : "Matched existing"} ${pc.bold(id)}  ${memory.path}`));
    }
  });

function getReadTarget(vault: Vault, idOrPath: string): Memory | null {
  const exact = getMemory(vault, idOrPath);
  if (exact) return exact;

  // Shell completion may prefix a vault-relative path with "./". Only look
  // up that literal path within the indexed notes; don't resolve filesystem
  // paths or reinterpret a prefixed ID as an unprefixed ID.
  const portable = idOrPath.split(sep).join("/");
  if (!portable.startsWith("./")) return null;
  const path = portable.slice(2);
  const target = getMemory(vault, path);
  return target?.path === path ? target : null;
}

program
  .command("show")
  .argument("<id-or-path>", "memory id or vault-relative Markdown path")
  .description("Print one memory's original Markdown without reinforcing it")
  .option("--json", "output the relative path, parsed frontmatter, and body")
  .option("-d, --dir <dir>", "vault directory")
  .action((idOrPath: string, opts) => {
    const vault = resolveVault(opts.dir);
    const memory = getReadTarget(vault, idOrPath);
    if (!memory) return program.error("Memory not found. Use an id from recall or search.");
    // Exact paths remain usable to inspect conflicting copies before repair.
    if (idOrPath === memory.frontmatter.id && hasDuplicateTarget(vault, new Set([idOrPath]))) {
      return program.error("Cannot show a duplicate memory ID. Run engram doctor and use a vault-relative path.");
    }
    const { path, frontmatter, body } = memory;
    if (opts.json) return console.log(JSON.stringify({ path, frontmatter, body }, null, 2));
    process.stdout.write(readFileSync(memory.absPath));
  });

function linkSummary({ path, frontmatter: { id, title, status } }: Memory) {
  return { id, title, status, path };
}

program
  .command("links")
  .argument("<id-or-path>", "memory id or vault-relative Markdown path")
  .description("Trace direct links and backlinks across the vault without reinforcing memories")
  .option("--json", "output linked memory metadata and unresolved references")
  .option("-d, --dir <dir>", "vault directory")
  .action((idOrPath: string, opts) => {
    const vault = resolveVault(opts.dir);
    const memory = getReadTarget(vault, idOrPath);
    if (!memory) return program.error("Memory not found. Use an id from recall or search.");

    const memories = listMemories(vault);
    const duplicates = duplicateIds(memories);
    if (duplicates.has(idOrPath)) {
      return program.error("Cannot trace a duplicate memory ID. Run engram doctor and use a vault-relative path.");
    }
    const outgoing = memory.frontmatter.links.map(({ rel, to }) => {
      if (duplicates.has(to)) return { rel, to, target: null, ambiguous: true };
      const target = getMemory(vault, to);
      return { rel, to, target: target ? linkSummary(target) : null };
    });
    const incoming = memories.flatMap((source) =>
      source.frontmatter.links
        .filter(({ to }) => !duplicates.has(to) && getMemory(vault, to)?.path === memory.path)
        .map(({ rel }) => ({ rel, source: linkSummary(source) })),
    );
    const focus = linkSummary(memory);
    if (opts.json) return console.log(JSON.stringify({ memory: focus, outgoing, incoming }, null, 2));

    const label = (m: typeof focus) => `${m.id}  ${m.title} [${m.status}]`;
    console.log(pc.bold(label(focus)));
    if (!outgoing.length && !incoming.length) return console.log(pc.dim("No links or backlinks."));
    for (const { rel, to, target, ambiguous } of outgoing) {
      console.log(`  → ${rel}  ${target ? label(target) : pc.yellow(`${to} [${ambiguous ? "ambiguous" : "missing"}]`)}`);
    }
    for (const { rel, source } of incoming) {
      console.log(`  ← ${rel}  ${label(source)}`);
    }
  });

program
  .command("search")
  .argument("<query...>", "query terms")
  .description("BM25 search across the vault (add --hybrid to fuse with embeddings)")
  .addOption(new Option("--tier <tier>", "filter by tier").choices(TIERS))
  .option("--scope <scope>", "restrict to a namespace (plus global/unscoped memories)", parseScope)
  .option("--type <type>", "filter by exact, non-blank type", parseMemoryType)
  .addOption(new Option("--status <status>", "filter by status").choices(MEMORY_STATUSES))
  .option("--limit <n>", "max results (non-negative integer)", parseCount("--limit"), 10)
  .option("--hybrid", "fuse lexical BM25 with embedding similarity (requires an embedding provider)")
  .option("--json", "output JSON")
  .option("-d, --dir <dir>", "vault directory")
  .action(async (query: string[], opts) => {
    const vault = resolveVault(opts.dir);
    const q = query.join(" ");
    const options = { scope: opts.scope, tier: opts.tier, type: opts.type, status: opts.status, limit: opts.limit };
    const hits = opts.hybrid ? await semanticSearch(vault, q, options) : search(vault, q, options);
    if (opts.json) return console.log(JSON.stringify(hits, null, 2));
    if (hits.length === 0) return console.log(pc.dim("No matches."));
    for (const h of hits) {
      console.log(`${pc.red(h.score.toFixed(2))}  ${pc.bold(h.title)} ${pc.dim(`[${h.tier}] ${h.id}`)}`);
      console.log(`     ${pc.dim(h.snippet)}`);
    }
  });

program
  .command("recall")
  .argument("<query...>", "query terms")
  .description("Agent-facing retrieval: relevance blended with retention and reinforcement")
  .option("--limit <n>", "max results (non-negative integer)", parseCount("--limit"), 10)
  .addOption(new Option("--tier <tier>", "restrict to one tier").choices(TIERS))
  .option("--type <type>", "filter by exact, non-blank type", parseMemoryType)
  .option("--as-of <date>", "evaluate retention and validity on this date, excluding later-created notes (YYYY-MM-DD)")
  .option("--include-deprecated", "include deprecated/superseded memories")
  .option("--scope <scope>", "restrict to a namespace (plus global/unscoped memories)", parseScope)
  .option("--reinforce", "reinforce the top results (spaced repetition)")
  .option("--json", "output JSON")
  .option("-d, --dir <dir>", "vault directory")
  .action((query: string[], opts) => {
    const asOf = parseCalendarDate(opts.asOf);
    if (opts.asOf !== undefined && !asOf) return program.error("--as-of requires a valid date (YYYY-MM-DD).");
    const vault = resolveVault(opts.dir);
    let hits;
    try {
      hits = recall(vault, query.join(" "), {
        limit: opts.limit,
        tier: opts.tier,
        type: opts.type,
        asOf,
        includeDeprecated: Boolean(opts.includeDeprecated),
        scope: opts.scope,
        reinforce: Boolean(opts.reinforce),
      });
    } catch (error) {
      if (!(error instanceof AmbiguousReinforceError || error instanceof InvalidReinforcementSourceError)) throw error;
      return program.error(error.message);
    }
    if (opts.json) return console.log(JSON.stringify(hits, null, 2));
    if (hits.length === 0) return console.log(pc.dim("No matches."));
    for (const h of hits) {
      const rc = retentionColor(h.retention);
      console.log(`${pc.red(h.finalScore.toFixed(2))}  ${pc.bold(h.title)} ${pc.dim(`[${h.tier}] ${h.id}`)} ${rc(pct(h.retention))} ${pc.dim(`×${h.strength}`)}`);
    }
  });

program
  .command("context")
  .argument("<query...>", "query terms")
  .description("Pack a token-budgeted block of the most relevant memories for prompt injection")
  .option("--budget <n>", "approximate token budget (non-negative integer)", parseCount("--budget"), 1500)
  .option("--strict-budget", "skip entries that exceed the estimated budget; emit only Markdown on stdout unless --json")
  .addOption(new Option("--tier <tier>", "restrict to one tier").choices(TIERS))
  .option("--scope <scope>", "restrict to a namespace (plus global/unscoped memories)", parseScope)
  .option("--type <type>", "filter by exact, non-blank type", parseMemoryType)
  .option("--body", "include a short body excerpt under each entry")
  .option("--json", "output JSON (text + used + tokensEstimate)")
  .option("-d, --dir <dir>", "vault directory")
  .action((query: string[], opts) => {
    const vault = resolveVault(opts.dir);
    const pack = packContext(vault, query.join(" "), {
      budget: opts.budget,
      strictBudget: Boolean(opts.strictBudget),
      tier: opts.tier as Tier | undefined,
      scope: opts.scope,
      type: opts.type,
      includeBody: Boolean(opts.body),
    });
    if (opts.json) return console.log(JSON.stringify(pack, null, 2));
    if (opts.strictBudget) {
      if (pack.text) process.stdout.write(pack.text);
      else console.error(pack.dropped ? "No memories fit the estimated budget." : "No relevant memories.");
      return;
    }
    if (pack.used.length === 0) return console.log(pc.dim("No relevant memories."));
    console.log(pack.text);
    console.log(pc.dim(`\n  ${pack.used.length} memories · ~${pack.tokensEstimate} tokens`));
  });

program
  .command("reinforce")
  .argument("<ids...>", "memory IDs or vault-relative paths to reinforce once each")
  .description("Bump strength and reset the decay clock (spaced repetition)")
  .option("-d, --dir <dir>", "vault directory")
  .action((ids: string[], opts) => {
    const vault = resolveVault(opts.dir);
    // Resolve the whole batch before writing, including aliases for the same note.
    const targets = new Set<string>();
    for (const [index, key] of ids.entries()) {
      const memory = getMemory(vault, key);
      if (!memory) return program.error(`Memory not found at argument ${index + 1}. Nothing reinforced.`);
      targets.add(memory.frontmatter.id);
    }
    if (hasDuplicateTarget(vault, targets)) {
      return program.error("Cannot reinforce a duplicate memory ID. Run engram doctor. Nothing reinforced.");
    }
    let updated;
    try {
      updated = reinforce(vault, [...targets]);
    } catch (error) {
      if (!(error instanceof AmbiguousReinforceError || error instanceof InvalidReinforcementSourceError)) throw error;
      return program.error(error.message);
    }
    for (const m of updated) {
      console.log(pc.green(`Reinforced ${m.frontmatter.id}  ${pc.bold(m.frontmatter.title)}  → strength ${m.frontmatter.strength}`));
    }
  });

program
  .command("decay")
  .description("Run the forgetting pass (dry-run unless --apply)")
  .option("--apply", "deprecate forgettable memories")
  .option("--json", "output JSON")
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir);
    let summary;
    try {
      summary = runDecay(vault, { apply: Boolean(opts.apply) });
    } catch (error) {
      if (!(error instanceof InvalidDecaySourceError)) throw error;
      return program.error(error.message);
    }
    if (opts.json) return console.log(JSON.stringify(summary, null, 2));
    console.log(
      `Evaluated ${pc.bold(String(summary.evaluated))} · forgettable ${pc.red(String(summary.forgettable))} · ` +
        (summary.applied ? `${pc.red(`deprecated ${summary.deprecated}`)}` : pc.dim("dry-run (use --apply)")),
    );
    for (const r of summary.rows.filter((x) => x.forgettable)) {
      console.log(`  ${pc.red(pct(r.retention))}  ${r.title} ${pc.dim(`[${r.tier}] ${r.id}`)}`);
    }
  });

program
  .command("consolidate")
  .description("Cluster aged, reinforced episodic memories into semantic ones (dry-run unless --apply)")
  .option("--apply", "write consolidated semantic memories")
  .option("--json", "output JSON")
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir);
    let summary;
    try {
      summary = runConsolidation(vault, { apply: Boolean(opts.apply) });
    } catch (error) {
      if (!(error instanceof AmbiguousConsolidationError)) throw error;
      return program.error(error.message);
    }
    if (opts.json) return console.log(JSON.stringify(summary, null, 2));
    console.log(
      `Eligible ${pc.bold(String(summary.eligible))} · clusters ${pc.bold(String(summary.clusters.length))} · ` +
        (summary.applied ? pc.green(`written ${summary.written}`) : pc.dim("dry-run (use --apply)")),
    );
    summary.clusters.forEach((c, i) => {
      console.log(`  cluster ${i + 1}: ${c.sourceIds.length} sources · ${pc.dim(c.sharedTokens.join(", "))}`);
    });
  });

program
  .command("vectors")
  .description("Build the embedding index for hybrid search (needs OPENAI_API_KEY in .env or env)")
  .option("--model <model>", "embedding model", "text-embedding-3-small")
  .option("--rebuild", "re-embed every memory (ignore the incremental hash cache)")
  .option("-d, --dir <dir>", "vault directory")
  .action(async (opts) => {
    const vault = resolveVault(opts.dir);
    if (!process.env.OPENAI_API_KEY) {
      console.error(pc.red("OPENAI_API_KEY is not set. Put it in a .env at the vault root (keep it out of git), e.g. OPENAI_API_KEY=sk-..."));
      process.exit(1);
    }
    if (vault.config.embeddings.provider !== "openai") {
      vault.config.embeddings = { provider: "openai", model: opts.model };
      saveConfig(vault.root, vault.config);
      console.log(pc.dim(`Set embeddings.provider = openai (${opts.model}) in .engram/config.json`));
    }
    if (!getProvider(vault.config)) {
      console.error(pc.red("No embedding provider resolved."));
      process.exit(1);
    }
    console.log(pc.dim("Embedding memories…"));
    const r = await buildVectors(vault, { rebuild: Boolean(opts.rebuild) });
    console.log(
      pc.green(`Vectors ready for ${r.total} memories`) +
        pc.dim(` (${r.embedded} embedded, ${r.reused} reused). Use \`engram search <q> --hybrid\`.`),
    );
  });

program
  .command("promote")
  .argument("<id>", "memory ID or vault-relative path")
  .description("Promote a semantic/episodic memory to procedural (an operating rule)")
  .option("-d, --dir <dir>", "vault directory")
  .action((id: string, opts) => {
    const vault = resolveVault(opts.dir);
    const target = getMemory(vault, id);
    if (!target) return program.error("Memory not found. Nothing promoted.");
    if (hasDuplicateTarget(vault, new Set([target.frontmatter.id]))) {
      return program.error("Cannot promote a duplicate memory ID. Run engram doctor. Nothing promoted.");
    }
    const updated = updateMemory(vault, id, (m) => {
      m.frontmatter.tier = "procedural";
      m.frontmatter.confidence = "high";
    });
    if (!updated) return program.error("Memory not found. Nothing promoted.");
    console.log(pc.green(`Promoted ${updated.frontmatter.id} → procedural`));
  });

program
  .command("status")
  .description("Vault dashboard")
  .option("--json", "output aggregate statistics without paths or individual memories")
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir);
    const stats = vaultStats(vault);
    if (opts.json) {
      const { total, byTier, byStatus, avgRetention, decayingSoon } = stats;
      console.log(JSON.stringify({ total, byTier, byStatus, avgRetention, decayingSoon }, null, 2));
      return;
    }
    console.log(pc.bold(`\n  Engram · ${vault.root}\n`));

    const tierTable = new Table({
      head: ["tier", "count"].map((h) => pc.dim(h)),
      chars: borderless(),
    });
    for (const [tier, count] of Object.entries(stats.byTier)) tierTable.push([tier, String(count)]);
    console.log(tierTable.toString());

    console.log(
      `\n  total ${pc.bold(String(stats.total))}` +
        `   avg retention ${retentionColor(stats.avgRetention)(pct(stats.avgRetention))}` +
        `   decaying soon ${stats.decayingSoon > 0 ? pc.red(String(stats.decayingSoon)) : pc.green("0")}`,
    );
    console.log(
      `  ${pc.dim("status:")} ` +
        Object.entries(stats.byStatus)
          .map(([s, n]) => `${s} ${n}`)
          .join("  "),
    );

    if (stats.recentlyReinforced.length) {
      console.log(pc.dim("\n  recently reinforced"));
      for (const r of stats.recentlyReinforced) {
        console.log(`    ${pc.red(`×${r.strength}`)} ${pc.bold(r.title)} ${pc.dim(r.last_reinforced)}`);
      }
    }
    console.log();
  });

program
  .command("reindex")
  .description("Rebuild the search index from the markdown sources")
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir);
    const index = buildIndex(vault, true);
    console.log(pc.green(`Indexed ${Object.keys(index.docs).length} memories.`));
  });

program
  .command("export")
  .description("Export every memory as a portable JSON-Lines bundle (to stdout or a file)")
  .option("-o, --out <file>", "write to a file instead of stdout", (file: string) => {
    if (!file.trim()) return program.error("--out cannot be blank. Omit --out to export to stdout.");
    return file;
  })
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir);
    let jsonl;
    try {
      jsonl = exportJsonl(vault);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return program.error(error.message);
    }
    if (opts.out !== undefined) {
      try {
        writeExportFile(resolve(opts.out), `${jsonl}\n`);
      } catch (error) {
        if (error instanceof InvalidExportDestination) return program.error(error.message);
        const code = (error as NodeJS.ErrnoException).code;
        return program.error(`Cannot write export file${code ? ` (${code})` : ""}.`);
      }
      console.log(pc.green(`Exported ${jsonl.split("\n").filter(Boolean).length} memories → ${opts.out}`));
    } else {
      process.stdout.write(`${jsonl}\n`);
    }
  });

program
  .command("import")
  .argument("<file>", "JSON-Lines bundle to import ('-' for stdin)")
  .description("Import memories from a JSON-Lines bundle (id is the merge key; existing ids are skipped)")
  .option("--dry-run", "check the bundle and preview import counts without writing")
  .option("--json", "output import counts without note details")
  .option("--require-ids", "reject bundles that omit an ID instead of generating one")
  .option("-d, --dir <dir>", "vault directory")
  .action((file: string, opts) => {
    const vault = resolveVault(opts.dir);
    const bytes = readFileSync(file === "-" ? 0 : resolve(file));
    let jsonl;
    try {
      jsonl = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return program.error("Import bundle is not valid UTF-8. No notes imported.");
    }
    const dryRun = Boolean(opts.dryRun);
    let result;
    try {
      result = importJsonl(vault, jsonl, { dryRun, requireIds: Boolean(opts.requireIds), withCounts: true });
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof ImportWriteError)) throw error;
      return program.error(error.message);
    }
    if (!dryRun) buildIndex(vault);
    if (opts.json) {
      console.log(JSON.stringify({ dryRun, ...result }));
      return;
    }
    const { imported, skipped } = result;
    const action = dryRun ? "Would import" : "Imported";
    console.log(pc.green(`${action} ${imported} ${imported === 1 ? "memory" : "memories"}`) +
      pc.dim(` (${skipped} skipped — id already present).`));
  });

program
  .command("doctor")
  .option("--check-unindexed", "scan instead for notes filed outside the tier folders with an unknown tier")
  .description("Check vault integrity (exits non-zero on errors)")
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir, !opts.checkUnindexed);
    const report = opts.checkUnindexed ? checkUnindexed(vault) : doctor(vault);
    const unit = opts.checkUnindexed ? "Markdown files" : "memories";
    console.log(`Checked ${pc.bold(String(report.checked))} ${unit}.`);
    for (const issue of report.issues) {
      const tag = issue.level === "error" ? pc.red("error") : pc.yellow("warn ");
      console.log(`  ${tag} ${pc.dim(issue.memory)}  ${issue.message}`);
    }
    if (report.ok) console.log(pc.green("No errors."));
    process.exit(report.ok ? 0 : 1);
  });

program
  .command("panel")
  .description("Launch the web control panel")
  .option("-p, --port <port>", "port", "4319")
  .option("-d, --dir <dir>", "vault directory")
  .action((opts) => {
    const vault = resolveVault(opts.dir);
    const staticDir = resolvePanelDist();
    const server = createServer(vault, staticDir ? { staticDir } : {});
    const port = Number(opts.port);
    server.listen(port, "127.0.0.1", () => {
      console.log(pc.bold(`\n  Engram control panel`));
      console.log(`  ${pc.red("▸")} http://127.0.0.1:${port}\n`);
      if (!staticDir) {
        console.log(pc.yellow("  Panel UI build not found — API is live; build @engram/panel to serve the UI.\n"));
      } else {
        console.log(pc.dim(`  serving ${staticDir}\n`));
      }
    });
  });

function resolvePanelDist(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve("@engram/panel/package.json");
    const dist = join(dirname(pkg), "dist");
    return existsSync(join(dist, "index.html")) ? dist : undefined;
  } catch {
    return undefined;
  }
}

function borderless() {
  return {
    top: "",
    "top-mid": "",
    "top-left": "",
    "top-right": "",
    bottom: "",
    "bottom-mid": "",
    "bottom-left": "",
    "bottom-right": "",
    left: "  ",
    "left-mid": "",
    mid: "",
    "mid-mid": "",
    right: "",
    "right-mid": "",
    middle: "  ",
  };
}

program.parseAsync(process.argv);
