/** v0.3 tests: namespaces/scopes, reinforce-on-recall, portable export/import. */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCalendarDate } from "./dates.js";
import { doctor } from "./doctor.js";
import { packContext } from "./context.js";
import { invalidateStore } from "./store.js";
import { search } from "./search.js";
import { recall } from "./recall.js";
import { exportJsonl, importJsonl } from "./export.js";
import { parseFrontmatter, serializeMemory } from "./frontmatter.js";
import { addMemory, getMemory, listMemories, writeMemory } from "./vault.js";
import { inScope } from "./scope.js";
import { cleanupTempDirs, makeFrontmatter, makeTempVault } from "./_testutil.js";

afterEach(cleanupTempDirs);

describe("scope / namespacing", () => {
  it("inScope: unscoped is visible everywhere; scoped only in its namespace unless global", () => {
    expect(inScope({ scope: undefined, visibility: undefined }, "a")).toBe(true);
    expect(inScope({ scope: "a", visibility: undefined }, "a")).toBe(true);
    expect(inScope({ scope: "b", visibility: undefined }, "a")).toBe(false);
    expect(inScope({ scope: "b", visibility: "global" }, "a")).toBe(true);
    expect(inScope({ scope: "b", visibility: undefined }, undefined)).toBe(true); // no scope requested
  });

  it("recall with a scope returns that namespace plus unscoped/global, not other agents", () => {
    const v = makeTempVault();
    const a = addMemory(v, { title: "Deploy runbook", tier: "procedural", body: "kubernetes deploy steps", scope: "agent-a" });
    const b = addMemory(v, { title: "Deploy notes", tier: "episodic", body: "kubernetes deploy notes", scope: "agent-b" });
    const shared = addMemory(v, { title: "Deploy policy", tier: "semantic", body: "kubernetes deploy policy", visibility: "global", scope: "ops" });
    const unscoped = addMemory(v, { title: "Deploy lexicon", tier: "semantic", body: "kubernetes deploy glossary" });

    const ids = recall(v, "kubernetes deploy", { scope: "agent-a", limit: 10 }).map((h) => h.id);
    expect(ids).toContain(a.frontmatter.id);
    expect(ids).toContain(shared.frontmatter.id); // global crosses scopes
    expect(ids).toContain(unscoped.frontmatter.id); // unscoped visible everywhere
    expect(ids).not.toContain(b.frontmatter.id); // other agent's private memory excluded
  });

  it("filters by scope before the lexical cutoff, including with an explicit status", () => {
    const v = makeTempVault();
    addMemory(v, { title: "Quartz quartz", tier: "working", body: "quartz", scope: "blue" });
    addMemory(v, { title: "Local", tier: "working", body: "quartz", scope: "red" });
    addMemory(v, { title: "Shared", tier: "working", body: "quartz", scope: "blue", visibility: "global" });
    addMemory(v, { title: "Legacy", tier: "working", body: "quartz" });
    expect(search(v, "quartz", { limit: 1 })[0]?.title).toBe("Quartz quartz");
    const hits = search(v, "quartz", { scope: "red", status: "active", limit: 3 });
    expect(hits.map((hit) => hit.title).sort()).toEqual(["Legacy", "Local", "Shared"]);
  });

  it("filters by type before the recall and context candidate limits and reinforcement", () => {
    const v = makeTempVault();
    const filter = { tier: "semantic" as const, type: "decision", scope: "red" };
    // With maxItems=1, packing considers at most nine lexical candidates.
    for (let i = 0; i < 10; i++) {
      addMemory(v, { ...filter, type: "note", title: `Quartz quartz ${i}`, body: "quartz" });
    }
    addMemory(v, { ...filter, tier: "working", title: "Quartz draft", body: "quartz" });
    addMemory(v, { ...filter, scope: "blue", title: "Quartz alternate", body: "quartz" });
    const target = addMemory(v, { ...filter, title: "Decision", body: "choose quartz" });
    const id = target.frontmatter.id;
    expect(search(v, "quartz", { limit: 9 }).map(h => h.id)).not.toContain(id);
    const pack = packContext(v, "quartz", { ...filter, maxItems: 1 });
    expect(pack.used.map(h => h.id)).toEqual([id]);
    const hits = recall(v, "quartz", { ...filter, limit: 1, reinforce: true });
    expect(hits.map(h => h.id)).toEqual([id]);
    expect(listMemories(v).filter(m => m.frontmatter.strength > 0).map(m => m.frontmatter.id)).toEqual([id]);
  });

  it("reinforces identical content only in the namespace that added it", () => {
    const v = makeTempVault();
    const note = { title: "Water orchids", body: "Only on Sundays", tier: "working" as const };
    const red = addMemory(v, { ...note, scope: "red", author: "red-lead" });
    const blue = addMemory(v, { ...note, scope: " blue ", author: "blue-lead" });
    const repeat = addMemory(v, { ...note, scope: "blue" });

    expect(blue.frontmatter.id).not.toBe(red.frontmatter.id);
    expect(repeat.frontmatter).toMatchObject({ id: blue.frontmatter.id, author: "blue-lead", strength: 1 });
    expect(red.frontmatter.strength).toBe(0);
    for (const [scope, memory] of [["red", red], ["blue", blue]] as const) {
      expect(recall(v, "orchids", { scope }).map((h) => h.id)).toEqual([memory.frontmatter.id]);
    }
  });

  it("keeps global and unscoped additions separate from a scoped copy", () => {
    const v = makeTempVault();
    const note = { title: "Weekly checklist", tier: "semantic" as const };
    addMemory(v, { ...note, scope: "ops" });
    const global = addMemory(v, { ...note, scope: "ops", visibility: "global" });
    const legacy = addMemory(v, note);
    expect(listMemories(v)).toHaveLength(3);
    expect(recall(v, "checklist", { scope: "other" }).map((h) => h.id).sort())
      .toEqual([global.frontmatter.id, legacy.frontmatter.id].sort());
  });

  it("fills recall and context behind stronger out-of-scope and expired matches", () => {
    const v = makeTempVault();
    for (let i = 0; i < 24; i++) {
      const note = addMemory(v, {
        id: `blocked-${i}`, title: `Quartz ${i}`, tier: "semantic", body: "quartz quartz",
        ...(i % 2 ? { scope: "blue" } : { scope: "red", valid_until: "2001-01-01" }),
      });
      note.frontmatter.created = "2000-01-01";
      writeMemory(v, note);
    }
    addMemory(v, { id: "local", title: "Local", tier: "semantic", body: "quartz", scope: "red" });
    addMemory(v, { id: "shared", title: "Shared", tier: "semantic", body: "quartz", scope: "blue", visibility: "global" });

    const lexical = search(v, "quartz", { limit: 26 });
    expect(lexical.slice(0, 24).every((h) => h.id.startsWith("blocked-"))).toBe(true);
    const opts = { scope: "red", limit: 2 };
    const now = new Date("2026-01-01");
    const hits = recall(v, "quartz", opts, now);
    expect(hits.map((h) => h.id).sort()).toEqual(["local", "shared"]);
    expect(hits.map((h) => h.score)).toEqual(lexical.slice(-2).map((h) => h.score));
    expect(packContext(v, "quartz", { scope: "red", maxItems: 2 }).used.map((h) => h.id).sort())
      .toEqual(["local", "shared"]);

    const prior = recall(v, "quartz", { ...opts, asOf: new Date("2001-01-01") }, now);
    expect(prior.map((h) => h.id)).toEqual(["blocked-0", "blocked-2"]);
    expect(recall(v, "quartz", { ...opts, includeExpired: true }, now).map((h) => h.id))
      .toEqual(prior.map((h) => h.id));
  });
});

describe("recall dates", () => {
  it("accepts a real UTC calendar day without rolling over or dropping a suffix", () => {
    expect(parseCalendarDate("2024-02-29")?.toISOString()).toBe("2024-02-29T00:00:00.000Z");
    for (const bad of ["", "oops", "2025-02-29", "2026-04-31", "2026-01-01extra"]) {
      expect(parseCalendarDate(bad)).toBeUndefined();
    }
  });

  it("never reinforces a result with an invalid evaluation clock", () => {
    const v = makeTempVault();
    const note = addMemory(v, { title: "Beacon", tier: "working" });
    expect(() => recall(v, "beacon", { asOf: new Date(NaN), reinforce: true })).toThrow(RangeError);
    expect(note.frontmatter.strength).toBe(0);
  });
});

describe("reinforce-on-recall", () => {
  it("bumps strength of the top results only when opted in", () => {
    const v = makeTempVault();
    const m = addMemory(v, { title: "Pool tuning", tier: "semantic", body: "set the pool to 20", importance: 5 });
    recall(v, "pool tuning", { limit: 5 }); // no reinforce
    expect(getMemory(v, m.frontmatter.id)?.frontmatter.strength).toBe(0);
    recall(v, "pool tuning", { limit: 5, reinforce: true });
    expect(getMemory(v, m.frontmatter.id)?.frontmatter.strength).toBe(1);
  });
});

describe("portable export / import", () => {
  it("preserves existing and pending notes when distinct IDs generate the same filename", () => {
    const vault = makeTempVault();
    const dir = join(vault.root, "working");
    const original = serializeMemory(makeFrontmatter({ id: "old", tier: "working" }), "Keep me");
    writeFileSync(join(dir, "a-b-c.md"), original);
    const bundle = [
      { title: "A B", id: "c", body: "First" },
      { title: "A", id: "b-c", body: "Second" },
      { title: "A", id: "B-C", body: "Third" },
    ].map(row => JSON.stringify({ ...row, tier: "working" })).join("\n");
    const preview = importJsonl(vault, bundle, { dryRun: true });
    expect(preview).toEqual({ imported: 3, skipped: 0 });
    expect(readdirSync(dir)).toEqual(["a-b-c.md"]);
    expect(importJsonl(vault, bundle)).toEqual(preview);
    invalidateStore(vault.root);
    expect(readFileSync(join(dir, "a-b-c.md"), "utf8")).toBe(original);
    expect(getMemory(vault, "c")?.body).toBe("First");
    expect(getMemory(vault, "b-c")?.body).toBe("Second");
    expect(getMemory(vault, "B-C")?.body).toBe("Third");
    expect(readdirSync(dir).sort()).toEqual(["a-B-C-4.md", "a-b-c-2.md", "a-b-c-3.md", "a-b-c.md"]);
    expect(importJsonl(vault, bundle)).toEqual({ imported: 0, skipped: 3 });
  });

  it("previews existing and repeated ids without writing, then imports the first occurrence", () => {
    const vault = makeTempVault();
    addMemory(vault, { id: "old", title: "Existing", tier: "working" });
    const bundle = '{"id":"old"}\n{"id":"new","title":"First"}\n{"id":"new","title":"Second"}';
    const preview = importJsonl(vault, bundle, { dryRun: true });
    expect(preview).toEqual({ imported: 1, skipped: 2 });
    expect(listMemories(vault)).toHaveLength(1);
    expect(importJsonl(vault, bundle)).toEqual(preview);
    expect(getMemory(vault, "new")?.frontmatter.title).toBe("First");
  });

  it("generates omitted IDs and keeps numeric merge keys", () => {
    const vault = makeTempVault();
    const bundle = '{"title":"Generated"}\n{"id":0}\n{"id":"0"}';
    expect(importJsonl(vault, bundle)).toEqual({ imported: 2, skipped: 1 });
    expect(getMemory(vault, "0")?.frontmatter.id).toBe("0");
    expect(listMemories(vault).find(m => m.frontmatter.title === "Generated")?.frontmatter.id).toBeTruthy();
  });

  it.each([
    "{", "null", "[]", "42", '{"body":false}', JSON.stringify({ id: "invalid\nname" }),
    '{"id":"  "}', '{"id":null}', '{"id":false}', '{"id":[]}', '{"id":{}}',
  ])("rejects a bad row before writing: %s", (bad) => {
    const vault = makeTempVault();
    const bundle = `{"id":"first"}\r\n\r\n${bad}`;
    for (const dryRun of [true, false]) {
      expect(() => importJsonl(vault, bundle, { dryRun })).toThrow(/line 3/);
      expect(listMemories(vault)).toHaveLength(0);
    }
  });

  it("keeps path links usable after import renames or skips their target", () => {
    const src = makeTempVault();
    const path = "episodic/2025/2025-01-01-source.md";
    mkdirSync(join(src.root, "episodic", "2025"));
    writeFileSync(join(src.root, path), serializeMemory(makeFrontmatter({ id: "source" }), "Original"));
    const note = addMemory(src, {
      id: "review", title: "Review", tier: "semantic", body: path,
      links: [
        { to: path, rel: "informed_by" }, { to: "source", rel: "extends" }, { to: path, rel: "extends" },
      ],
    });
    const bundle = exportJsonl(src);
    expect(note.frontmatter.links[0]?.to).toBe(path);
    for (const existing of [false, true]) {
      const dest = makeTempVault();
      if (existing) addMemory(dest, { id: "source", title: "Moved", tier: "working" });
      const counts = existing ? { imported: 1, skipped: 1 } : { imported: 2, skipped: 0 };
      expect(importJsonl(dest, bundle, { dryRun: true })).toEqual(counts);
      expect(getMemory(dest, "review")).toBeNull();
      expect(importJsonl(dest, bundle)).toEqual(counts);
      const imported = getMemory(dest, "review");
      expect(imported?.body).toBe(path);
      expect(imported?.frontmatter.links).toEqual([
        { to: "source", rel: "informed_by" }, { to: "source", rel: "extends" }, { to: "source", rel: "extends" },
      ]);
      expect(doctor(dest).ok).toBe(true);
    }
  });

  it("rejects a duplicate merge key even when no links point to it", () => {
    const src = makeTempVault();
    for (const tier of ["episodic", "semantic"] as const) {
      const fm = makeFrontmatter({ id: "same", tier });
      writeFileSync(join(src.root, tier, "note.md"), serializeMemory(fm, tier));
    }
    expect(() => exportJsonl(src)).toThrow(/duplicate memory ID.*engram doctor/);
    expect(listMemories(src)).toHaveLength(2);
  });

  it("does not export unstable read-time IDs, but allows the same note once an ID is persisted", () => {
    for (const idField of ["", 'id: "  "\n', "id: false\n"]) {
      const src = makeTempVault();
      const path = join(src.root, "working", "draft.md");
      writeFileSync(path, `---\n${idField}title: Draft\ntier: working\n---\nSynthetic text.\n`);
      const note = getMemory(src, "working/draft.md");
      expect(note?.body).toBe("Synthetic text.");
      expect(() => exportJsonl(src)).toThrow(/"working\/draft\.md".*no usable explicit ID/);
      if (!note) throw new Error("expected the legacy note to remain readable");
      writeMemory(src, note); // Writing the note persists the previously temporary ID.
      expect(JSON.parse(exportJsonl(src)).id).toBe(note.frontmatter.id);
    }
  });

  it("blocks unsafe numeric YAML source IDs but keeps exact quoted and safe IDs", () => {
    const src = makeTempVault();
    const path = join(src.root, "working", "draft.md");
    for (const id of ["9007199254740993", "-9007199254740993", "1.25", ".inf"]) {
      const source = `---\nid: ${id}\ntier: working\n---\nFictional draft.\n`;
      writeFileSync(path, source);
      invalidateStore(src.root);
      expect(getMemory(src, "working/draft.md")?.body).toBe("Fictional draft.");
      expect(() => exportJsonl(src)).toThrow(/"working\/draft\.md".*safe-integer/);
      expect(readFileSync(path, "utf8")).toBe(source);
    }
    for (const [field, expected] of [
      ["9007199254740991", "9007199254740991"],
      ["-9007199254740991", "-9007199254740991"],
      ['"9007199254740993"', "9007199254740993"],
      ['"1.25"', "1.25"],
    ]) {
      writeFileSync(path, `---\nid: ${field}\ntier: working\n---\nFictional draft.\n`);
      invalidateStore(src.root);
      expect(JSON.parse(exportJsonl(src)).id).toBe(expected);
    }
  });

  it("rejects a path-looking ID rather than rewriting it or exporting an unimportable note", () => {
    const src = makeTempVault();
    const dest = makeTempVault();
    const fm = makeFrontmatter({ id: "episodic/c.md" });
    const path = join(src.root, "episodic", "d.md");
    const markdown = serializeMemory(fm, "original");
    writeFileSync(path, markdown);
    expect(() => exportJsonl(src)).toThrow(/"episodic\/d\.md".*import cannot use/);
    expect(() => importJsonl(dest, JSON.stringify(fm), { dryRun: true })).toThrow(/Invalid memory id/);
    expect(readFileSync(path, "utf8")).toBe(markdown);
  });

  it("does not guess at missing targets or rewrite valid ID references", () => {
    const src = makeTempVault();
    addMemory(src, { id: "other", title: "Other note", tier: "episodic" });
    const links = ["episodic/missing.md", "other"]
      .map((to) => ({ to, rel: "related" as const }));
    addMemory(src, { id: "review", title: "Review", tier: "semantic", links });
    const rows = exportJsonl(src).split("\n").map((line) => JSON.parse(line));
    expect(rows.find((row) => row.id === "review").links).toEqual(links);
  });

  it("round-trips memories with ids and scope preserved, and is idempotent", () => {
    const src = makeTempVault();
    addMemory(src, { title: "Fact one", tier: "semantic", body: "alpha body", scope: "team", author: "agent-x", visibility: "shared" });
    addMemory(src, { title: "Fact two", tier: "episodic", body: "beta body" });
    const bundle = exportJsonl(src);
    expect(bundle.split("\n").filter(Boolean)).toHaveLength(2);

    const dest = makeTempVault();
    const first = importJsonl(dest, bundle);
    expect(first.imported).toBe(2);
    const imported = listMemories(dest);
    expect(imported).toHaveLength(2);
    const scoped = imported.find((m) => m.frontmatter.scope === "team");
    expect(scoped?.frontmatter.author).toBe("agent-x");
    expect(scoped?.frontmatter.visibility).toBe("shared");

    // id is the merge key → re-import skips everything
    const second = importJsonl(dest, bundle);
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(2);
    expect(listMemories(dest)).toHaveLength(2);
  });
});

describe("frontmatter round-trip for v0.3 fields", () => {
  it("preserves scope, author, visibility", () => {
    const fm = makeFrontmatter({ scope: "proj-1", author: "claude", visibility: "private", id: "abc123de" });
    const parsed = parseFrontmatter(serializeMemory(fm, "body text"), "fallback").frontmatter;
    expect(parsed.scope).toBe("proj-1");
    expect(parsed.author).toBe("claude");
    expect(parsed.visibility).toBe("private");
    expect(parsed.id).toBe("abc123de");
  });
});
