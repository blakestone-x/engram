#!/usr/bin/env node
// @ts-check

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { addMemory, createServer, initVault, openVault, saveConfig, writeMemory } from "@engram/core";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages", "cli", "dist", "index.js");
const MCP = join(ROOT, "packages", "mcp", "dist", "index.js");
const FIXTURE = join(ROOT, "examples", "starter-vault");
const TOOLS = new Set([
  "engram_context", "engram_recall", "engram_remember",
  "engram_reinforce", "engram_stats",
]);
const Recall = z.array(z.object({
  id: z.string(), title: z.string(), strength: z.number(),
}));
const Context = z.object({
  text: z.string(), used: z.array(z.object({ id: z.string() })),
});
const Decay = z.object({ applied: z.boolean(), deprecated: z.number() });
const Consolidation = z.object({
  applied: z.boolean(), written: z.number(), eligible: z.number(),
  clusters: z.array(z.unknown()),
});
const Stats = z.object({ total: z.number() });
const ToolResult = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
});

/** @param {string[]} args @returns {string} */
function cli(args) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 15_000, windowsHide: true,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
}

/** @param {string} raw @returns {unknown} */
function decode(raw) {
  return JSON.parse(raw);
}

/** @param {string} root @returns {string} */
function snapshot(root) {
  /** @type {string[]} */
  const rows = [];
  /** @param {string} directory */
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        const path = relative(root, absolute).split(sep).join("/");
        const hash = createHash("sha256").update(readFileSync(absolute)).digest("hex");
        rows.push(path + "\0" + hash);
      } else throw new Error("Unexpected fixture entry: " + absolute);
    }
  }
  walk(root);
  return rows.sort().join("\n");
}

/** @param {Client} client @param {string} name @param {Record<string, unknown>} args */
async function callTool(client, name, args) {
  const result = ToolResult.parse(await client.callTool(
    { name, arguments: args }, undefined, { timeout: 5_000 },
  ));
  assert.notEqual(result.isError, true, name + " returned an MCP error");
  const text = result.content.map((item) => item.text).join("\n");
  assert.ok(text, name + " returned no text");
  return text;
}

/** @param {import("node:http").Server} server @returns {Promise<number>} */
async function listen(server) {
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise(undefined));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

/** @param {import("node:http").Server} server */
async function closeServer(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise((resolvePromise, rejectPromise) => {
    server.close((error) => error ? rejectPromise(error) : resolvePromise(undefined));
  });
}

/** @param {string} url */
async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200, url + " returned HTTP " + response.status);
  return response;
}

async function main() {
  const tempParent = resolve(tmpdir());
  const temporaryRoot = mkdtempSync(join(tempParent, "engram-smoke-"));
  try {
    const starter = join(temporaryRoot, "starter-vault");
    const panelVault = join(temporaryRoot, "panel-vault");
    const cliVault = join(temporaryRoot, "cli-vault");
    const mcpVault = join(temporaryRoot, "mcp-vault");
    cpSync(FIXTURE, starter, { recursive: true });
    cpSync(FIXTURE, panelVault, { recursive: true });

    const starterBeforeInit = snapshot(starter);
    assert.match(cli(["init", starter]), /Existing vault left unchanged/);
    assert.equal(snapshot(starter), starterBeforeInit, "init modified an existing starter vault");

    assert.match(cli(["init", cliVault]), /Initialized Engram vault/);
    const freshBeforeInit = snapshot(cliVault);
    assert.match(cli(["init", cliVault]), /Existing vault left unchanged/);
    assert.equal(snapshot(cliVault), freshBeforeInit, "init modified the welcome note or derived vault files");
    for (const kind of ["malformed-json", "invalid-setting", "directory"]) {
      const root = join(temporaryRoot, kind);
      const config = join(root, ".engram", "config.json");
      mkdirSync(dirname(config), { recursive: true });
      if (kind === "directory") {
        mkdirSync(config);
        writeFileSync(join(config, "keep.txt"), "original");
      } else {
        writeFileSync(config, kind === "malformed-json" ? "{" : '{"search":{"stemming":1}}');
      }
      const before = snapshot(root);
      const rejected = spawnSync(process.execPath, [CLI, "init", root], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(rejected.status, 1);
      assert.equal(rejected.stdout, "");
      assert.match(rejected.stderr, /vault config is invalid or unreadable/);
      assert.equal(snapshot(root), before, "init modified files after a failed config check");
    }
    const inventory = z.object({
      total: z.number(), byTier: z.record(z.string(), z.number()),
      byStatus: z.record(z.string(), z.number()),
      avgRetention: z.number().min(0).max(1), decayingSoon: z.number(),
    }).strict();
    const status = (dir = cliVault) => inventory.parse(decode(cli(["status", "--json", "--dir", dir])));
    const empty = status(initVault(join(temporaryRoot, "empty")).root);
    assert.equal(empty.total, 0);
    assert.equal(empty.avgRetention, 0);
    assert.equal(empty.decayingSoon, 0);
    const receiptDir = join(temporaryRoot, "empty");
    const addArgs = ["add", "--dir", receiptDir, "--title", "Receipt", "--body", "Example", "--json"];
    const receipt = z.object({ id: z.string(), path: z.string(), created: z.boolean() }).strict();
    const pipeVault = initVault(join(temporaryRoot, "pipe-vault")).root;
    const pipeArgs = ["add", "--dir", pipeVault, "--title", "Shift handoff", "--json"];
    // A failed pipe must not reinforce an existing title-only memory either.
    assert.equal(receipt.parse(decode(cli(pipeArgs))).created, true);
    const beforePipe = snapshot(pipeVault);
    for (const input of ["", " \t\n"]) {
      const failed = spawnSync(process.execPath, [CLI, ...pipeArgs, "--body", "-"], {
        input, encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /--body.*stdin/);
      assert.equal(snapshot(pipeVault), beforePipe, "Empty pipe changed the vault");
    }
    const input = "Check the café\nFollow up at noon.";
    const piped = receipt.parse(decode(execFileSync(process.execPath, [CLI, ...pipeArgs, "-b", "-"], {
      input, encoding: "utf8", timeout: 15_000, windowsHide: true,
    })));
    assert.equal(piped.created, true);
    const shownPipe = decode(cli(["show", piped.id, "--json", "--dir", pipeVault]));
    assert.equal(z.object({ body: z.string() }).parse(shownPipe).body.trim(), input);
    console.log("CLI piped body and title-only add checks passed");
    // Invalid visibility used to disappear on reload, breaking duplicate matching.
    const visibilityDir = initVault(join(temporaryRoot, "visibility")).root;
    const visibleArgs = ["add", "--dir", visibilityDir, "--title", "Handoff", "--scope", "ops", "--json"];
    for (const value of ["private", "shared", "global"]) {
      const args = [...visibleArgs, "--visibility", value];
      const saved = receipt.parse(decode(cli(args)));
      assert.equal(saved.created, true);
      assert.deepEqual(decode(cli(args)), { ...saved, created: false });
    }
    const beforeVisibility = snapshot(visibilityDir);
    for (const value of ["", "  ", "gloabl"]) {
      const invalid = spawnSync(process.execPath, [CLI, ...visibleArgs, "--visibility", value], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--visibility.*private.*shared.*global/s);
      assert.equal(snapshot(visibilityDir), beforeVisibility, "Invalid visibility changed the vault");
    }
    console.log("CLI visibility validation and duplicate matching passed");
    const first = receipt.parse(decode(cli(addArgs)));
    assert.equal(first.created, true);
    assert.match(first.path, /^working\//);
    assert.deepEqual(decode(cli([...addArgs, "--tier", "semantic"])), { ...first, created: false });
    assert.equal(status(receiptDir).total, 1);
    const other = receipt.parse(decode(cli([...addArgs, "--scope", "other"])));
    assert.equal(other.created, true);
    assert.notEqual(other.id, first.id);
    // An empty shell variable must not turn scoped writes or reads into unscoped ones.
    const beforeBlankScope = snapshot(receiptDir);
    for (const args of [
      [...addArgs, "--scope", "  "],
      ["search", "Receipt", "--dir", receiptDir, "--scope="],
      ["recall", "Receipt", "--dir", receiptDir, "--reinforce", "--scope", ""],
      ["context", "Receipt", "--dir", receiptDir, "--scope", " \t "],
    ]) {
      const invalid = spawnSync(process.execPath, [CLI, ...args], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--scope.*blank/);
      assert.equal(snapshot(receiptDir), beforeBlankScope, "Blank scope changed the vault");
    }
    const searchArgs = ["search", "Receipt", "--dir", receiptDir, "--json"];
    for (const value of ["", "deprected"]) {
      const invalid = spawnSync(process.execPath, [CLI, ...searchArgs, "--status", value], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--status.*deprecated/s);
      assert.equal(snapshot(receiptDir), beforeBlankScope, "Invalid status changed the vault");
    }
    // A blank type must not silently create a note or search every type.
    for (const args of [
      ["add", "--dir", receiptDir, "--title", "Blank type", "--type="],
      [...searchArgs, "--type", ""],
      ["recall", "Receipt", "--dir", receiptDir, "--reinforce", "--type="],
      ["context", "Receipt", "--dir", receiptDir, "--type", "  "],
      [...searchArgs, "--hybrid", "--type", "  "],
    ]) {
      const invalid = spawnSync(process.execPath, [CLI, ...args], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--type.*blank/);
      assert.equal(snapshot(receiptDir), beforeBlankScope, "Blank type changed the vault");
    }
    const active = decode(cli([...searchArgs, "--status", "active"]));
    assert.deepEqual(active, decode(cli(searchArgs)));
    assert.ok(Array.isArray(active) && active.length > 0);
    assert.deepEqual(decode(cli([...searchArgs, "--status", "deprecated"])), []);
    const padded = cli(["recall", "Receipt", "--dir", receiptDir, "--scope", " other ", "--json"]);
    const scopedIds = Recall.parse(decode(padded)).map((item) => item.id);
    assert.deepEqual(scopedIds.sort(), [first.id, other.id].sort());
    assert.equal(cli(["show", first.id, "--dir", receiptDir]), readFileSync(join(receiptDir, first.path), "utf8"));
    const custom = receipt.parse(decode(cli([
      "add", "--dir", receiptDir, "--title", "Custom Receipt", "--type", "project log", "--json",
    ])));
    const typeHits = z.array(z.object({ id: z.string() }));
    const logs = typeHits.parse(decode(cli([...searchArgs, "--type", "project log"])));
    assert.deepEqual(logs, [{ id: custom.id }]);
    const typeFilter = ["Receipt", "--dir", receiptDir, "--type", "project log", "--tier", "working", "--json"];
    assert.deepEqual(typeHits.parse(decode(cli(["recall", ...typeFilter]))), logs);
    assert.deepEqual(Context.parse(decode(cli(["context", ...typeFilter]))).used, logs);
    const noMatch = ["Receipt", "--dir", receiptDir, "--tier", "semantic", "--reinforce", "--json"];
    const beforeFiltered = snapshot(receiptDir);
    assert.deepEqual(decode(cli(["recall", ...noMatch])), []);
    assert.equal(snapshot(receiptDir), beforeFiltered, "Empty filtered recall changed the vault");
    const notes = typeHits.parse(decode(cli([...searchArgs, "--type", "note"])));
    assert.deepEqual(notes.map((hit) => hit.id).sort(), [first.id, other.id].sort());
    cli([
      "add", "--dir", cliVault, "--title", "Smoke beacon memory",
      "--tier", "episodic", "--importance", "6",
      "--summary", "A unique smoke beacon for retrieval.",
      "--body", "The smoke beacon survives recall and reinforcement.",
    ]);
    const hits = Recall.parse(decode(cli(["recall", "smoke beacon", "--json", "--dir", cliVault])));
    const hit = hits.find((item) => item.title === "Smoke beacon memory");
    assert.ok(hit, "CLI recall omitted the new memory");
    assert.ok(cli(["recall", "smoke beacon", "--dir", cliVault]).includes(hit.id));
    // An empty shell variable must not redirect reads or writes to the current vault.
    const beforeShow = snapshot(cliVault);
    for (const args of [
      ["add", "--dir", "", "-t", "Wrong vault", "--json"],
      ["status", "-d", "   ", "--json"],
      ["init", ""],
    ]) {
      const invalid = spawnSync(process.execPath, [CLI, ...args], {
        cwd: cliVault, encoding: "utf8", timeout: 15_000,
      });
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /Vault directory cannot be blank/);
      assert.equal(invalid.stdout, "");
      assert.equal(snapshot(cliVault), beforeShow, "Blank directory changed the current vault");
    }
    const discovered = execFileSync(process.execPath, [CLI, "status", "--json"], {
      cwd: cliVault, encoding: "utf8", timeout: 15_000,
    });
    assert.equal(Stats.parse(decode(discovered)).total, status().total);
    // A typo used to write a file outside the directories scanned by recall and export.
    for (const args of [
      ["add", "--title", "Unreachable note"],
      ["add", "--title", hit.title, "--body", "The smoke beacon survives recall and reinforcement."],
      ["search", "smoke beacon"],
      ["context", "smoke beacon"],
    ]) {
      const invalidTier = spawnSync(process.execPath, [CLI, ...args, "--dir", cliVault, "--tier", "sematic"], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalidTier.status, 1);
      assert.equal(invalidTier.stdout, "");
      assert.match(invalidTier.stderr, /--tier.*semantic/);
      assert.equal(snapshot(cliVault), beforeShow, "Invalid tier changed the vault");
    }
    // An empty title used to come back as the generated filename on read.
    for (const title of ["", " \t "]) {
      const invalid = spawnSync(process.execPath, [
        CLI, "add", "--dir", cliVault, "-t", title, "--body", "Blank title probe",
      ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--title.*blank/);
      assert.equal(snapshot(cliVault), beforeShow, "Blank title changed the vault");
    }
    // Rounding 7.5 to 8 would silently pin the new note.
    for (const value of ["7.5", "0", "11", "urgent", "0x9", "1e1", ""]) {
      const invalid = spawnSync(process.execPath, [
        CLI, "add", "--dir", cliVault, "--title", "Invalid importance", "-i", value,
      ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--importance requires.*1 to 10/);
      assert.equal(snapshot(cliVault), beforeShow, "Invalid importance changed the vault");
    }
    const shown = z.object({
      path: z.string(), frontmatter: z.object({ id: z.string(), importance: z.number() }), body: z.string(),
    }).strict().parse(decode(cli(["show", hit.id, "--json", "--dir", cliVault])));
    assert.equal(shown.frontmatter.id, hit.id);
    assert.equal(shown.frontmatter.importance, 6);
    assert.match(shown.body, /survives recall and reinforcement/);
    const original = readFileSync(join(cliVault, shown.path), "utf8");
    const relativeReadPath = "." + sep + shown.path.split("/").join(sep);
    for (const key of [hit.id, shown.path, relativeReadPath, "./" + shown.path]) {
      assert.equal(cli(["show", key, "--dir", cliVault]), original);
    }
    assert.equal(cli(["show", relativeReadPath, "--json", "--dir", cliVault]),
                 cli(["show", shown.path, "--json", "--dir", cliVault]));
    for (const target of [join(cliVault, shown.path), "./" + hit.id, "./episodic/../" + shown.path]) {
      const invalidPath = spawnSync(process.execPath, [CLI, "show", target, "--dir", cliVault], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalidPath.status, 1);
      assert.equal(invalidPath.stdout, "");
      assert.match(invalidPath.stderr, /Memory not found/);
    }
    const missing = spawnSync(process.execPath, [CLI, "show", "missing", "--dir", cliVault], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /Memory not found/);
    assert.equal(snapshot(cliVault), beforeShow, "show changed the vault");
    const badDate = spawnSync(process.execPath, [
      CLI, "recall", "smoke beacon", "--as-of", "2025-02-29", "--reinforce", "--dir", cliVault,
    ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.equal(badDate.status, 1);
    assert.equal(badDate.stdout, "");
    assert.match(badDate.stderr, /YYYY-MM-DD/);
    assert.equal(snapshot(cliVault), beforeShow, "Invalid recall date changed the vault");
    for (const args of [
      ["recall", "--reinforce", "--limit", "-1"],
      ["recall", "--reinforce", "--limit", "Infinity"],
      ["search", "--limit", "1.5"],
      ["search", "--hybrid", "--limit", "9007199254740992"],
    ]) {
      const invalid = spawnSync(process.execPath, [CLI, ...args, "smoke beacon", "--json", "--dir", cliVault], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--limit requires/);
    }
    assert.deepEqual(decode(cli(["recall", "smoke beacon", "--limit", "0", "--reinforce", "--json", "--dir", cliVault])), []);
    assert.equal(snapshot(cliVault), beforeShow, "Invalid or zero limit changed the vault");
    const filtered = ["search", "smoke beacon", "--json", "--dir", cliVault, "--tier", "semantic"];
    assert.deepEqual(decode(cli([...filtered, "--hybrid"])), [], "Hybrid fallback ignored --tier");
    const context = Context.parse(decode(cli([
      "context", "smoke beacon", "--budget", "300", "--json", "--dir", cliVault,
    ])));
    assert.match(context.text, /Smoke beacon memory/);
    assert.ok(context.used.some((entry) => entry.id === hit.id));
    const strict = ["context", "smoke beacon", "--strict-budget", "--dir", cliVault];
    assert.equal(cli([...strict, "--budget", "300"]), context.text, "Strict stdout must be just the block");
    for (const args of [
      ["--budget", "1k"], ["--budget", "-1"], ["--budget", "1.5"],
      ["--budget", "9007199254740992"], ["--strict-budget", "--budget", "0x20"],
    ]) {
      const invalid = spawnSync(process.execPath, [CLI, "context", "smoke beacon", ...args, "--json", "--dir", cliVault], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /--budget requires/);
    }
    assert.equal(cli([...strict, "--budget", "0"]), "");
    const tooSmall = spawnSync(process.execPath, [CLI, ...strict, "--budget", "1"], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(tooSmall.status, 0);
    assert.equal(tooSmall.stdout, "");
    assert.match(tooSmall.stderr, /No memories fit/);
    const beforeReinforce = snapshot(cliVault);
    const missingTarget = spawnSync(process.execPath, [CLI, "reinforce", hit.id, "missing", "--dir", cliVault], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(missingTarget.status, 1);
    assert.equal(missingTarget.stdout, "");
    assert.match(missingTarget.stderr, /Memory not found at argument 2/);
    assert.equal(snapshot(cliVault), beforeReinforce, "Missing target caused partial reinforcement");
    const output = cli(["reinforce", hit.id, shown.path, hit.id, "--dir", cliVault]);
    assert.equal(output.trim().split("\n").length, 1);
    const after = Recall.parse(decode(cli(["recall", "smoke beacon", "--json", "--dir", cliVault])));
    assert.equal(after.find((entry) => entry.id === hit.id)?.strength, hit.strength + 1);
    console.log("CLI init, write, recall, show, context, and reinforcement passed");

    assert.match(cli(["links", hit.id, "--dir", cliVault]), /No links or backlinks/);
    const derived = addMemory(openVault(cliVault), {
      title: "Beacon review", tier: "semantic",
      links: [{ rel: "informed_by", to: shown.path }, { rel: "related", to: "absent" }],
    });
    const beforeStatus = snapshot(cliVault);
    const counts = status();
    assert.equal(counts.total, 3);
    assert.equal(counts.byTier.episodic, 1);
    assert.equal(counts.byTier.semantic, 2);
    assert.equal(counts.byStatus.active, 3);
    assert.ok(cli(["status", "--dir", cliVault]).includes(hit.title));
    assert.equal(snapshot(cliVault), beforeStatus, "status changed the vault");
    console.log("CLI aggregate status and human dashboard passed");

    const beforeLinks = snapshot(cliVault);
    const links = decode(cli(["links", derived.path, "--json", "--dir", cliVault]));
    const nativeLinkPath = "." + sep + derived.path.split("/").join(sep);
    assert.deepEqual(decode(cli(["links", nativeLinkPath, "--json", "--dir", cliVault])), links);
    assert.deepEqual(links, {
      memory: { id: derived.frontmatter.id, title: "Beacon review", path: derived.path, status: "active" },
      outgoing: [
        { rel: "informed_by", to: shown.path,
          target: { id: hit.id, title: hit.title, path: shown.path, status: "active" } },
        { rel: "related", to: "absent", target: null },
      ],
      incoming: [],
    });
    const backlinks = cli(["links", hit.id, "--dir", cliVault]);
    assert.ok(backlinks.includes("← informed_by  " + derived.frontmatter.id));
    assert.equal(snapshot(cliVault), beforeLinks, "links changed the vault");
    console.log("CLI link resolution, missing targets and backlinks passed");

    const backup = join(temporaryRoot, "backup.jsonl");
    cli(["export", "--dir", cliVault, "--out", backup]);
    const goodBundle = readFileSync(backup, "utf8");
    assert.ok(goodBundle.includes(hit.id));
    assert.equal(cli(["export", "--dir", cliVault]), goodBundle);
    for (const flags of [["--out", ""], ["--out="], ["-o", "   "]]) {
      const failed = spawnSync(process.execPath, [CLI, "export", "--dir", cliVault, ...flags], {
        cwd: temporaryRoot, encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /--out cannot be blank/);
      assert.ok(!failed.stderr.includes(hit.id));
    }
    assert.ok(!readdirSync(temporaryRoot).some(name => !name.trim()));
    console.log("Blank export destinations rejected without printing memories");
    const archivalOutput = join(temporaryRoot, "atomic-backup");
    mkdirSync(archivalOutput);
    const existingBundle = join(archivalOutput, "last-good.jsonl");
    const missingBundle = join(archivalOutput, "first-export.jsonl");
    const existingBytes = '{"id":"older","title":"Earlier backup","body":"Earlier fictional backup"}\n';
    writeFileSync(existingBundle, existingBytes);
    if (process.platform !== "win32") chmodSync(existingBundle, 0o640);
    const hook = join(temporaryRoot, "fixture-export-short-write.cjs");
    writeFileSync(hook, `
      const fs = require("node:fs");
      const { syncBuiltinESMExports } = require("node:module");
      const write = fs.writeFileSync;
      const rename = fs.renameSync;
      fs.writeFileSync = (target, content, options) => {
        if (process.env.ENGRAM_FIXTURE_MODE === "short" &&
            (typeof target === "number" || target === process.env.ENGRAM_FIXTURE_OUT) &&
            typeof content === "string" && content.includes('"body"')) {
          write(target, content.slice(0, 19), options);
          throw Object.assign(new Error("synthetic private diagnostic"), { code: "ENOSPC" });
        }
        return write(target, content, options);
      };
      fs.renameSync = (from, target) => {
        if (process.env.ENGRAM_FIXTURE_MODE === "rename" && target === process.env.ENGRAM_FIXTURE_OUT) {
          throw Object.assign(new Error("synthetic rename diagnostic"), { code: "EACCES" });
        }
        return rename(from, target);
      };
      syncBuiltinESMExports();
    `);
    for (const target of [existingBundle, missingBundle]) {
      for (const [mode, expected] of [["short", "ENOSPC"], ["rename", "EACCES"]]) {
        const failed = spawnSync(process.execPath, [
          "--require", hook, CLI, "export", "--dir", cliVault, "--out", target,
        ], {
          env: { ...process.env, ENGRAM_FIXTURE_OUT: target, ENGRAM_FIXTURE_MODE: mode },
          encoding: "utf8", timeout: 15_000, windowsHide: true,
        });
        assert.equal(failed.status, 1, failed.stderr);
        assert.equal(failed.stdout, "");
        assert.match(failed.stderr, new RegExp(`Cannot write export file.*${expected}`));
        assert.doesNotMatch(failed.stderr, /synthetic private diagnostic|synthetic rename diagnostic|oldest backup/);
        assert.equal(readFileSync(existingBundle, "utf8"), existingBytes, "failed export damaged the prior bundle");
        assert.deepEqual(readdirSync(archivalOutput), ["last-good.jsonl"], "failed export left another file");
      }
    }
    if (process.platform !== "win32") {
      const linkedBundle = join(archivalOutput, "linked.jsonl");
      linkSync(existingBundle, linkedBundle);
      const linked = spawnSync(process.execPath, [CLI, "export", "--dir", cliVault, "--out", linkedBundle], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(linked.status, 1);
      assert.match(linked.stderr, /must be a regular file/);
      assert.equal(readFileSync(linkedBundle, "utf8"), existingBytes);
      assert.equal(readFileSync(existingBundle, "utf8"), existingBytes);
      rmSync(linkedBundle);
    }
    const actual = cli(["export", "--dir", cliVault]);
    cli(["export", "--dir", cliVault, "--out", existingBundle]);
    cli(["export", "--dir", cliVault, "--out", missingBundle]);
    assert.equal(readFileSync(existingBundle, "utf8"), actual);
    assert.equal(readFileSync(missingBundle, "utf8"), actual);
    if (process.platform !== "win32") {
      assert.equal(statSync(existingBundle).mode & 0o777, 0o640);
      assert.equal(statSync(missingBundle).mode & 0o077, 0);
    }
    const restoredOutput = initVault(join(temporaryRoot, "atomic-restored"));
    cli(["import", existingBundle, "--dir", restoredOutput.root, "--require-ids"]);
    assert.equal(Stats.parse(decode(cli(["status", "--dir", restoredOutput.root, "--json"]))).total,
      actual.trim().split("\n").length);
    console.log("CLI export preserves prior backups on a short write or rename failure and restores a successful bundle");
    const byId = addMemory(openVault(cliVault), {
      title: "ID reference", tier: "working", links: [{ rel: "related", to: hit.id }],
    });
    cpSync(join(cliVault, shown.path), join(cliVault, "semantic", "copy.md"));
    const beforeExport = snapshot(cliVault);
    const retry = spawnSync(process.execPath, [
      CLI, "add", "--dir", cliVault, "--title", hit.title,
      "--body", "The smoke beacon survives recall and reinforcement.", "--json",
    ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.equal(retry.status, 1);
    assert.equal(retry.stdout, "");
    assert.match(retry.stderr, /duplicate memory ID.*engram doctor/);
    assert.doesNotMatch(retry.stderr, /beacon|at addMemoryWithResult/i);
    assert.equal(snapshot(cliVault), beforeExport, "Ambiguous add changed the vault");
    for (const flags of [[], ["--json"]]) {
      /** @type {import("node:child_process").SpawnSyncReturns<string>} */
      const failed = spawnSync(process.execPath, [CLI, "show", hit.id, "--dir", cliVault, ...flags], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /duplicate memory ID.*engram doctor.*path/);
    }
    const failedTrace = spawnSync(process.execPath, [CLI, "links", hit.id, "--json", "--dir", cliVault], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(failedTrace.status, 1);
    assert.equal(failedTrace.stdout, "");
    assert.match(failedTrace.stderr, /duplicate memory ID.*engram doctor.*path/);
    const trace = ["links", byId.path, "--dir", cliVault];
    assert.match(cli(trace), /\[ambiguous\]/);
    assert.deepEqual(decode(cli([...trace, "--json"])), {
      memory: { id: byId.frontmatter.id, title: "ID reference", path: byId.path, status: "active" },
      outgoing: [{ rel: "related", to: hit.id, target: null, ambiguous: true }],
      incoming: [],
    });
    assert.deepEqual(decode(cli(["links", derived.path, "--json", "--dir", cliVault])), links);
    const diagnosis = spawnSync(process.execPath, [CLI, "doctor", "--dir", cliVault], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(diagnosis.status, 1);
    const conflict = diagnosis.stdout.split("\n").find((line) => line.includes("duplicate id"));
    assert.ok(conflict?.includes(hit.id));
    assert.ok(conflict?.includes(JSON.stringify(shown.path)));
    assert.ok(conflict?.includes('"semantic/copy.md"'));
    for (const path of [shown.path, "semantic/copy.md"]) {
      const copy = z.object({ path: z.string() }).parse(decode(cli(["show", path, "--dir", cliVault, "--json"])));
      assert.equal(copy.path, path);
      const incoming = cli(["links", path, "--dir", cliVault]);
      assert.ok(!incoming.includes(byId.frontmatter.id));
      assert.equal(incoming.includes(derived.frontmatter.id), path === shown.path);
    }
    assert.equal(snapshot(cliVault), beforeExport, "Comparing duplicate copies changed the vault");
    const ambiguous = spawnSync(process.execPath, [CLI, "reinforce", derived.path, hit.id, "--dir", cliVault], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(ambiguous.status, 1);
    assert.equal(ambiguous.stdout, "");
    assert.match(ambiguous.stderr, /duplicate memory ID.*engram doctor/);
    assert.equal(snapshot(cliVault), beforeExport, "Ambiguous target caused partial reinforcement");
    for (const target of ["missing", hit.id, shown.path]) {
      const failed = spawnSync(process.execPath, [CLI, "promote", target, "--dir", cliVault], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, target === "missing" ? /Memory not found/ : /duplicate memory ID.*engram doctor/);
      assert.equal(snapshot(cliVault), beforeExport, "Failed promotion changed the vault");
    }
    for (const flags of [[], ["--out", backup]]) {
      const failed = spawnSync(process.execPath, [CLI, "export", "--dir", cliVault, ...flags], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /duplicate memory ID.*engram doctor/);
      assert.ok(!failed.stderr.includes(cliVault) && !failed.stderr.includes(hit.id));
      assert.doesNotMatch(failed.stderr, /beacon|at exportJsonl/i);
    }
    assert.equal(readFileSync(backup, "utf8"), goodBundle);
    assert.equal(snapshot(cliVault), beforeExport);
    console.log("Duplicate-ID export preserved the vault and existing backup");

    const portableVault = initVault(join(temporaryRoot, "portable-vault")).root;
    writeFileSync(join(portableVault, "working", "glaze.md"),
      '---\nid: "batch:01"\ntitle: Ceramic glaze\ntier: working\n---\nA synthetic note.\n');
    const portableBefore = snapshot(portableVault);
    const missingBackup = join(temporaryRoot, "not-created.jsonl");
    for (const flags of [[], ["--out", backup], ["--out", missingBackup]]) {
      const failed = spawnSync(process.execPath, [CLI, "export", "--dir", portableVault, ...flags], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /"working\/glaze\.md".*import cannot use/);
      assert.ok(!failed.stderr.includes("batch:01") && !failed.stderr.includes(portableVault));
    }
    assert.equal(existsSync(missingBackup), false);
    assert.equal(readFileSync(backup, "utf8"), goodBundle);
    assert.equal(snapshot(portableVault), portableBefore);
    console.log("Nonportable IDs stop export before printing or replacing a bundle");

    const stableExportVault = initVault(join(temporaryRoot, "stable-export-source")).root;
    const stableImportVault = initVault(join(temporaryRoot, "stable-export-dest")).root;
    addMemory(openVault(stableExportVault), { title: "Indexed first", tier: "working", id: "indexed-first" });
    const draft = join(stableExportVault, "semantic", "draft.md");
    const draftMarkdown = "---\ntitle: Handwritten draft\ntier: semantic\n---\nSynthetic draft body.\n";
    writeFileSync(draft, draftMarkdown); // Scanned after the valid working note.
    const draftBefore = snapshot(stableExportVault);
    const draftBackup = join(temporaryRoot, "draft-export.jsonl");
    for (const flags of [[], ["--out", backup], ["--out", draftBackup]]) {
      const result = spawnSync(process.execPath, [CLI, "export", "--dir", stableExportVault, ...flags], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /"semantic\/draft\.md".*no usable explicit ID.*Assign a stable ID/);
      assert.ok(!result.stderr.includes(stableExportVault) && !result.stderr.includes("Synthetic draft body"));
      assert.ok(!result.stderr.includes("indexed-first"));
    }
    assert.equal(snapshot(stableExportVault), draftBefore, "Rejected export changed source files");
    assert.equal(existsSync(draftBackup), false);
    assert.equal(readFileSync(backup, "utf8"), goodBundle);
    assert.ok(cli(["show", "semantic/draft.md", "--dir", stableExportVault]).includes("Synthetic draft body."));

    writeFileSync(draft, draftMarkdown.replace("title:", "id: stable-draft\ntitle:"));
    for (const expected of [2, 0]) {
      assert.match(cli(["export", "--dir", stableExportVault, "--out", draftBackup]), /Exported 2 memories/);
      assert.equal(cli(["export", "--dir", stableExportVault]), readFileSync(draftBackup, "utf8"));
      assert.deepEqual(decode(cli(["import", draftBackup, "--dir", stableImportVault, "--require-ids", "--json"])), {
        dryRun: false, imported: expected, skipped: 2 - expected, skippedExisting: 2 - expected,
        skippedRepeated: 0, generatedIds: 0, suffixedPaths: 0,
      });
    }
    console.log("Export rejects temporary IDs; stable IDs round-trip without repeat imports");

    const longIdSource = initVault(join(temporaryRoot, "long-id-source")).root;
    const longIdDestination = initVault(join(temporaryRoot, "long-id-destination")).root;
    const asciiId = `catalog-${"x".repeat(300)}`;
    const unicodeId = `catalog-${"é".repeat(120)}`; // short in characters, oversized in UTF-8
    /** @param {string} id @param {string} title @param {string} body @param {{ to: string, rel: string }[]} [links] */
    const note = (id, title, body, links = []) => [
      "---", `id: ${JSON.stringify(id)}`, `title: ${title}`, "tier: working",
      "summary: Synthetic backup example", `links: ${JSON.stringify(links)}`, "---", body, "",
    ].join("\n");
    writeFileSync(join(longIdSource, "working", "ascii.md"), note(asciiId, "Archive sample", "Catalog entry.",
      [{ to: "working/unicode.md", rel: "related" }]));
    writeFileSync(join(longIdSource, "working", "unicode.md"), note(unicodeId, "Ceramic sample", "Glaze entry.",
      [{ to: asciiId, rel: "related" }]));
    const sourceBefore = snapshot(longIdSource);
    const bundleWithLongIds = join(temporaryRoot, "long-id.jsonl");
    assert.match(cli(["export", "--dir", longIdSource, "--out", bundleWithLongIds]), /Exported 2 memories/);
    const longBundleBytes = readFileSync(bundleWithLongIds, "utf8");
    assert.equal(cli(["export", "--dir", longIdSource]), longBundleBytes);

    const collisionPath = join(longIdDestination, "working",
      `ceramic-sample-${createHash("sha256").update(unicodeId).digest("hex")}.md`);
    const neighbor = note("neighbor", "Existing note", "Unchanged neighbor.");
    writeFileSync(collisionPath, neighbor);
    const longDestinationBefore = snapshot(longIdDestination);
    const longImportArgs = ["import", bundleWithLongIds, "--dir", longIdDestination, "--json", "--require-ids"];
    const longCounts = { imported: 2, skipped: 0, skippedExisting: 0, skippedRepeated: 0, generatedIds: 0, suffixedPaths: 1 };
    assert.deepEqual(decode(cli([...longImportArgs, "--dry-run"])), { dryRun: true, ...longCounts });
    assert.equal(snapshot(longIdDestination), longDestinationBefore);
    assert.deepEqual(decode(cli(longImportArgs)), { dryRun: false, ...longCounts });

    const reading = z.object({ frontmatter: z.object({
      id: z.string(), links: z.array(z.object({ to: z.string(), rel: z.string() })),
    }), path: z.string(), body: z.string() });
    const unicodeCopy = reading.parse(decode(cli(["show", unicodeId, "--dir", longIdDestination, "--json"])));
    assert.deepEqual(unicodeCopy.frontmatter, { id: unicodeId, links: [{ to: asciiId, rel: "related" }] });
    assert.equal(unicodeCopy.path, `working/ceramic-sample-${createHash("sha256").update(unicodeId).digest("hex")}-2.md`);
    assert.equal(unicodeCopy.body, "Glaze entry.");
    const asciiCopy = reading.parse(decode(cli(["show", asciiId, "--dir", longIdDestination, "--json"])));
    assert.deepEqual(asciiCopy.frontmatter, { id: asciiId, links: [{ to: unicodeId, rel: "related" }] });
    assert.equal(asciiCopy.body, "Catalog entry.");
    cli(["doctor", "--dir", longIdDestination]);
    assert.equal(readFileSync(collisionPath, "utf8"), neighbor);
    const beforeReplay = snapshot(join(longIdDestination, "working"));
    assert.deepEqual(decode(cli(longImportArgs)), {
      dryRun: false, imported: 0, skipped: 2, skippedExisting: 2, skippedRepeated: 0, generatedIds: 0, suffixedPaths: 0,
    });
    assert.equal(snapshot(join(longIdDestination, "working")), beforeReplay);
    assert.equal(snapshot(longIdSource), sourceBefore);
    assert.equal(readFileSync(bundleWithLongIds, "utf8"), longBundleBytes);
    console.log("Long portable IDs and links survive CLI export and replay without overwriting colliding files");

    const numericVault = initVault(join(temporaryRoot, "import-number-ids")).root;
    const numericInput = join(temporaryRoot, "numeric-ids.jsonl");
    const numericBefore = snapshot(numericVault);
    for (const number of ["9007199254740992", "9007199254740993", "-9007199254740992", "1.25"]) {
      const input = '{"id":"fictional-first","body":"first-row-notes"}\n' +
        '{"id":' + number + ',"body":"unsafe-row-notes"}\n';
      writeFileSync(numericInput, input, "utf8");
      for (const file of [numericInput, "-"]) {
        for (const mode of [[], ["--dry-run"]]) {
          const failure = spawnSync(process.execPath, [
            CLI, "import", file, "--dir", numericVault, "--require-ids", "--json", ...mode,
          ], { input: file === "-" ? input : undefined, encoding: "utf8",
            timeout: 15_000, windowsHide: true });
          assert.equal(failure.status, 1, failure.stderr);
          assert.equal(failure.stdout, "");
          assert.match(failure.stderr, /Invalid memory id on line 2: use a quoted string/);
          for (const secret of [number, "fictional-first", "first-row-notes", "unsafe-row-notes"]) {
            assert.ok(!failure.stderr.includes(secret));
          }
          assert.equal(snapshot(numericVault), numericBefore);
        }
      }
    }
    const exactNumericIds = ["9007199254740991", "9007199254740992", "9007199254740993"];
    writeFileSync(numericInput,
      '{"id":9007199254740991,"title":"Safe numeric merge key"}\n' +
      '{"id":"9007199254740992","title":"Ceramic sample A"}\n' +
      '{"id":"9007199254740993","title":"Ceramic sample B"}\n', "utf8");
    const countImport = z.object({ imported: z.number(), skipped: z.number() });
    for (const mode of [[], ["--dry-run"]]) {
      assert.deepEqual(countImport.parse(decode(cli([
        "import", numericInput, "--dir", numericVault, "--require-ids", "--json", ...mode,
      ]))), mode.length ? { imported: 0, skipped: 3 } : { imported: 3, skipped: 0 });
    }
    const ids = cli(["export", "--dir", numericVault]).trim().split("\n")
      .map(line => z.object({ id: z.string() }).parse(decode(line)).id);
    for (const id of exactNumericIds) assert.ok(ids.includes(id));
    console.log("CLI rejects unsafe numeric IDs before any writes and preserves quoted large IDs");

    const yamlIdSource = initVault(join(temporaryRoot, "numeric-yaml-source")).root;
    const yamlIdDest = initVault(join(temporaryRoot, "numeric-yaml-dest")).root;
    const idNote = join(yamlIdSource, "semantic", "rehearsal.md");
    const originalId = "9007199254740993";
    addMemory(openVault(yamlIdSource), { id: "working-neighbor", title: "Neighbor", tier: "working" });
    const unsafeMarkdown = [
      "---", `id: ${originalId}`, "title: Rehearsal", "tier: semantic", "---", "Fictional source bytes.",
    ].join("\n");
    writeFileSync(idNote, unsafeMarkdown);
    assert.equal(reading.parse(decode(cli(["show", "semantic/rehearsal.md", "--dir", yamlIdSource, "--json"]))).body,
      "Fictional source bytes.", "Tolerant ordinary read must still work");
    const yamlBefore = snapshot(yamlIdSource);
    const correctedBundle = join(temporaryRoot, "corrected-id.jsonl");
    for (const flags of [[], ["--out", backup], ["--out", correctedBundle]]) {
      const rejected = spawnSync(process.execPath, [CLI, "export", "--dir", yamlIdSource, ...flags], {
        encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(rejected.status, 1);
      assert.equal(rejected.stdout, "");
      assert.match(rejected.stderr, /"semantic\/rehearsal\.md".*safe-integer.*quote/);
      for (const withheld of [originalId, "9007199254740992", yamlIdSource, "Fictional source bytes."]) {
        assert.ok(!rejected.stderr.includes(withheld));
      }
    }
    assert.equal(existsSync(correctedBundle), false);
    assert.equal(readFileSync(backup, "utf8"), goodBundle);
    assert.equal(snapshot(yamlIdSource), yamlBefore);

    writeFileSync(idNote, unsafeMarkdown.replace(originalId, JSON.stringify(originalId)));
    writeFileSync(join(yamlIdSource, "semantic", "safe-number.md"), unsafeMarkdown.replace(originalId, "9007199254740991"));
    cli(["export", "--dir", yamlIdSource, "--out", correctedBundle]);
    assert.deepEqual(countImport.parse(decode(cli([
      "import", correctedBundle, "--dir", yamlIdDest, "--require-ids", "--json",
    ]))), { imported: 3, skipped: 0 });
    for (const id of [originalId, "9007199254740991"]) {
      assert.equal(reading.parse(decode(cli(["show", id, "--dir", yamlIdDest, "--json"]))).frontmatter.id, id);
    }
    console.log("Export refuses unsafe numeric YAML source IDs without affecting readback or the previous bundle");

    const encodingVault = initVault(join(temporaryRoot, "import-encoding")).root;
    const encodingBefore = snapshot(encodingVault);
    const badBytes = Buffer.concat([
      Buffer.from('{"id":"good","title":"intact first row"}\n{"id":"damaged","body":"fixture '),
      Buffer.from([0xff]),
      Buffer.from('"}\n'),
    ]);
    const badUtf8 = join(temporaryRoot, "damaged.jsonl");
    writeFileSync(badUtf8, badBytes);
    for (const file of [badUtf8, "-"]) {
      for (const flags of [[], ["--dry-run"]]) {
        const failed = spawnSync(process.execPath, [
          CLI, "import", file, "--dir", encodingVault, "--require-ids", "--json", ...flags,
        ], { input: file === "-" ? badBytes : undefined, encoding: "utf8", timeout: 15_000, windowsHide: true });
        assert.equal(failed.status, 1);
        assert.equal(failed.stdout, "");
        assert.match(failed.stderr, /not valid UTF-8/);
        assert.doesNotMatch(failed.stderr, /intact first row|fixture|damaged/);
        assert.equal(snapshot(encodingVault), encodingBefore, "invalid bytes modified the destination");
      }
    }
    const badEscaped = join(temporaryRoot, "unpaired.jsonl");
    for (const row of [
      { id: "bad-body", body: "fixture \uD800" },
      { id: "bad-id-\uDC00", body: "fixture" },
      { id: "bad-link", links: [{ to: "\uDFFF", rel: "related" }] },
    ]) {
      const bundle = '{"id":"good","title":"intact first row"}\n' + JSON.stringify(row) + "\n";
      writeFileSync(badEscaped, bundle, "utf8");
      for (const flags of [[], ["--dry-run"]]) {
        const failed = spawnSync(process.execPath, [
          CLI, "import", badEscaped, "--dir", encodingVault, "--require-ids", "--json", ...flags,
        ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
        assert.equal(failed.status, 1, failed.stderr);
        assert.equal(failed.stdout, "");
        assert.match(failed.stderr, /Invalid Unicode on line 2: unpaired surrogate/);
        assert.doesNotMatch(failed.stderr, /intact first row|fixture|bad-link/);
        assert.equal(snapshot(encodingVault), encodingBefore, "invalid Unicode modified the destination");
      }
    }

    const badTextSource = initVault(join(temporaryRoot, "export-unpaired")).root;
    writeFileSync(join(badTextSource, "working", "invalid.md"),
      '---\nid: "fixture-\\uD800"\n---\nFictional note\n', "utf8");
    const refusedBundle = join(temporaryRoot, "refused.jsonl");
    const failedExport = spawnSync(process.execPath, [
      CLI, "export", "--dir", badTextSource, "--out", refusedBundle,
    ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.equal(failedExport.status, 1, failedExport.stderr);
    assert.equal(failedExport.stdout, "");
    assert.match(failedExport.stderr, /contains an unpaired Unicode surrogate/);
    assert.equal(existsSync(refusedBundle), false);
    const validUtf8 = join(temporaryRoot, "international.jsonl");
    const body = "Café ☕ and literal replacement glyph � and emoji 🏺";
    const validRow = JSON.stringify({ id: "international", body })
      .replace("🏺", "\\ud83c\\udffa");
    writeFileSync(validUtf8, "\uFEFF" + validRow + "\n", "utf8");
    const importedUtf8 = z.object({ imported: z.number() }).parse(decode(cli([
      "import", validUtf8, "--dir", encodingVault, "--require-ids", "--json",
    ])));
    assert.equal(importedUtf8.imported, 1);
    const shownUtf8 = z.object({ body: z.string() }).parse(decode(cli([
      "show", "international", "--dir", encodingVault, "--json",
    ])));
    assert.equal(shownUtf8.body, body);
    console.log("CLI handoff rejects malformed UTF-8 and unpaired Unicode escapes without changing notes");

    const byteSource = initVault(join(temporaryRoot, "export-byte-source")).root;
    const byteDestination = initVault(join(temporaryRoot, "export-byte-restored")).root;
    const sourceFolder = join(byteSource, "working");
    const goodBody = "Literal � is not a decoding error. Café 🏺";
    writeFileSync(join(sourceFolder, "a-valid.md"),
      "\uFEFF---\nid: readable\ntitle: A valid note\n---\n" + goodBody + "\n", "utf8");
    const byteBundle = join(temporaryRoot, "byte-bundle.jsonl");
    cli(["export", "--dir", byteSource, "--out", byteBundle]);
    const originalBundle = readFileSync(byteBundle, "utf8");
    const item = z.object({ id: z.string(), body: z.string() }).parse(decode(originalBundle.trim()));
    assert.deepEqual(item, { id: "readable", body: goodBody });
    cli(["import", byteBundle, "--dir", byteDestination, "--require-ids"]);
    assert.equal(z.object({ body: z.string() }).parse(decode(cli([
      "show", "readable", "--dir", byteDestination, "--json",
    ]))).body, goodBody);

    const badNote = join(sourceFolder, "z-invalid.md");
    writeFileSync(badNote, Buffer.concat([
      Buffer.from("---\nid: damaged-source\ntitle: Not for diagnostics\n---\nA fictional body "),
      Buffer.from([0xff]),
      Buffer.from(".\n"),
    ]));
    const byteSourceBefore = snapshot(byteSource);
    // Keep normal reads available for inspecting and repairing the source note.
    const badShown = z.object({ body: z.string() }).parse(decode(cli([
      "show", "damaged-source", "--dir", byteSource, "--json",
    ])));
    assert.equal(badShown.body, "A fictional body �.");
    const nonexistentBundle = join(temporaryRoot, "no-partial-bundle.jsonl");
    for (const flags of [[], ["--out", byteBundle], ["--out", nonexistentBundle]]) {
      const failed = spawnSync(process.execPath, [
        CLI, "export", "--dir", byteSource, ...flags,
      ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
      assert.equal(failed.status, 1, failed.stderr);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /working\/z-invalid\.md.*not valid UTF-8/);
      assert.doesNotMatch(failed.stderr, /Not for diagnostics|A fictional body/);
      assert.equal(readFileSync(byteBundle, "utf8"), originalBundle);
      assert.equal(existsSync(nonexistentBundle), false);
      assert.equal(snapshot(byteSource), byteSourceBefore);
    }
    console.log("CLI export refuses lossy source bytes but restores valid BOM and replacement text");
    // Retrieval may generate a derived search index; warm it read-only
    // before comparing the source bytes and the reinforcement audit.
    assert.match(cli(["recall", "diagnostics", "--dir", byteSource, "--json"]), /damaged-source/);
    const beforeReinforcement = snapshot(byteSource);
    for (const args of [
      ["reinforce", "readable", "damaged-source"],
      ["recall", "diagnostics", "--reinforce", "--json"],
      ["add", "--title", "Not for diagnostics", "--body", "A fictional body �.", "--json"],
    ]) {
      const refused = spawnSync(process.execPath, [CLI, ...args, "--dir", byteSource],
        { encoding: "utf8", timeout: 15_000, windowsHide: true });
      assert.equal(refused.status, 1);
      assert.equal(refused.stdout, "");
      assert.match(refused.stderr, /not valid UTF-8.*Nothing reinforced/);
      assert.doesNotMatch(refused.stderr, /damaged-source|z-invalid|A fictional body/);
      assert.equal(snapshot(byteSource), beforeReinforcement);
    }
    const byteServer = createServer(openVault(byteSource));
    try {
      const port = await listen(byteServer);
      const response = await fetch(`http://127.0.0.1:${port}/api/memories/damaged-source/reinforce`,
        { method: "POST", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 409);
      assert.match(await response.text(), /not valid UTF-8.*Nothing reinforced/);
      assert.equal(snapshot(byteSource), beforeReinforcement);
    } finally {
      await closeServer(byteServer);
    }
    const originalInvalid = readFileSync(badNote);
    assert.match(cli(["reinforce", "readable", "--dir", byteSource]), /strength 1/);
    assert.deepEqual(readFileSync(badNote), originalInvalid);


    const scalarSource = initVault(join(temporaryRoot, "import-scalar-source")).root;
    const scalarRestore = initVault(join(temporaryRoot, "import-scalar-restore")).root;
    const scalarInput = join(temporaryRoot, "plain-scalar-input.jsonl");
    const dateId = "2026-10-03";
    const dateMemory = {
      id: dateId, title: dateId, summary: "2001-01-01", type: "1:20",
      tags: ["1:20", dateId], scope: dateId, author: dateId,
      created: "2021-06-01", valid_until: "2030-06-01",
      body: "Synthetic observation at the ceramics workshop",
    };
    const linkedMemory = {
      id: "linked-observation", title: "Follow-up observation",
      links: [{ to: dateId, rel: "informed_by" }], body: "Synthetic follow-up",
    };
    writeFileSync(scalarInput, [dateMemory, linkedMemory].map((note) => JSON.stringify(note)).join("\n") + "\n");
    const scalarFlags = ["import", scalarInput, "--dir", scalarSource, "--require-ids", "--json"];
    const scalarBefore = snapshot(scalarSource);
    const initialCounts = { imported: 2, skipped: 0, skippedExisting: 0, skippedRepeated: 0,
      generatedIds: 0, suffixedPaths: 0 };
    assert.deepEqual(decode(cli([...scalarFlags, "--dry-run"])), { dryRun: true, ...initialCounts });
    assert.equal(snapshot(scalarSource), scalarBefore);
    assert.deepEqual(decode(cli(scalarFlags)), { dryRun: false, ...initialCounts });
    const fields = z.object({
      id: z.string(), title: z.string(), summary: z.string(), type: z.string(), tags: z.array(z.string()),
      scope: z.string(), author: z.string(), created: z.string(), valid_until: z.string(), body: z.string(),
    });
    for (const dir of [scalarSource, scalarRestore]) {
      if (dir === scalarRestore) {
        const output = join(temporaryRoot, "plain-scalar-export.jsonl");
        cli(["export", "--dir", scalarSource, "--out", output]);
        cli(["import", output, "--require-ids", "--dir", scalarRestore]);
      }
      const shown = z.object({ frontmatter: z.record(z.string(), z.unknown()), body: z.string() })
        .parse(decode(cli(["show", dateId, "--dir", dir, "--json"])));
      assert.deepEqual(fields.parse({ ...shown.frontmatter, body: shown.body }), dateMemory);
      const linked = z.object({ frontmatter: z.object({
        links: z.array(z.object({ to: z.string(), rel: z.string() })),
      }) }).parse(decode(cli(["show", linkedMemory.id, "--dir", dir, "--json"])));
      assert.deepEqual(linked.frontmatter.links, linkedMemory.links);
    }
    const scalarApplied = snapshot(join(scalarSource, "working"));
    const repeatCounts = { ...initialCounts, imported: 0, skipped: 2, skippedExisting: 2 };
    assert.deepEqual(decode(cli([...scalarFlags, "--dry-run"])), { dryRun: true, ...repeatCounts });
    assert.deepEqual(decode(cli(scalarFlags)), { dryRun: false, ...repeatCounts });
    assert.equal(snapshot(join(scalarSource, "working")), scalarApplied);
    console.log("CLI preserves date-like strings and merge IDs across repeated import and restore");

    const importVault = initVault(join(temporaryRoot, "import-counts")).root;
    const old = z.object({ id: z.string(), path: z.string() }).parse(decode(
      cli(["add", "--dir", importVault, "--title", "Existing ceramic note", "--json"]),
    ));
    const oldPath = join(importVault, old.path);
    const oldBytes = readFileSync(oldPath);
    const importPath = join(temporaryRoot, "counts-bundle.jsonl");
    const rows = [
      { id: old.id, title: "Conflicting existing note", tier: "working" },
      { id: old.id, title: "Repeated existing note", tier: "working" },
      { id: "part-1", title: "Glaze", tier: "working" },
      { id: "part-1", title: "Repeated new note", tier: "working" },
      { id: "1", title: "Glaze part", tier: "working" },
      { title: "Regenerated ID note", tier: "working" },
    ];
    const bundle = rows.map((row) => JSON.stringify({ ...row, body: "BUNDLE_BODY_MARKER" })).join("\n");
    const importBefore = snapshot(importVault);
    const flags = ["--dir", importVault, "--json"];
    writeFileSync(importPath, bundle + "\n{");
    const invalidImport = spawnSync(process.execPath,
      [CLI, "import", importPath, ...flags, "--dry-run"],
      { encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.equal(invalidImport.status, 1);
    assert.equal(invalidImport.stdout, "");
    assert.match(invalidImport.stderr, /Invalid JSON on line 7/);
    assert.equal(snapshot(importVault), importBefore, "invalid preview changed the vault");

    writeFileSync(importPath, bundle);
    const expectedImportCounts = {
      imported: 3, skipped: 3, skippedExisting: 1, skippedRepeated: 2, generatedIds: 1, suffixedPaths: 1,
    };
    assert.deepEqual(decode(cli(["import", importPath, ...flags, "--dry-run"])),
                     { dryRun: true, ...expectedImportCounts });
    assert.equal(snapshot(importVault), importBefore, "JSON preview changed the vault");
    assert.deepEqual(decode(cli(["import", importPath, ...flags])),
                     { dryRun: false, ...expectedImportCounts });
    assert.deepEqual(readFileSync(oldPath), oldBytes);
    assert.equal(existsSync(join(importVault, "working", "glaze-part-1-2.md")), true);
    assert.equal(readFileSync(importPath, "utf8"), bundle);
    console.log("CLI JSON preview matches actual import counts without writing or printing note details");

    const fixedIdsVault = initVault(join(temporaryRoot, "required-ids")).root;
    const fixedIdsBundle = join(temporaryRoot, "required-ids.jsonl");
    const explicit = { id: "glaze-01", title: "Sample glaze", body: "SYNTHETIC_IMPORT_SENTINEL", tier: "working" };
    const strictArgs = ["import", fixedIdsBundle, "--require-ids", "--json", "--dir", fixedIdsVault];
    const unchangedVault = snapshot(fixedIdsVault);
    for (const badEntry of [
      { title: explicit.body }, { id: "", title: explicit.body }, { id: null, title: explicit.body },
      { id: true, title: explicit.body }, { id: ["not-an-id"], title: explicit.body },
    ]) {
      writeFileSync(fixedIdsBundle, [explicit, badEntry].map((row) => JSON.stringify(row)).join("\n"));
      for (const mode of [[], ["--dry-run"]]) {
        const rejected = spawnSync(process.execPath, [CLI, ...strictArgs, ...mode], {
          encoding: "utf8", timeout: 15_000, windowsHide: true,
        });
        assert.equal(rejected.status, 1);
        assert.equal(rejected.stdout, "");
        assert.match(rejected.stderr, /(?:Invalid|Missing) memory id on line 2/);
        assert.ok(!rejected.stderr.includes(explicit.body));
        assert.equal(snapshot(fixedIdsVault), unchangedVault, "invalid required-ID import changed the vault");
      }
    }
    writeFileSync(fixedIdsBundle, JSON.stringify(explicit) + "\n");
    const firstStable = { imported: 1, skipped: 0, skippedExisting: 0, skippedRepeated: 0,
                          generatedIds: 0, suffixedPaths: 0 };
    assert.deepEqual(decode(cli([...strictArgs, "--dry-run"])), { dryRun: true, ...firstStable });
    assert.equal(snapshot(fixedIdsVault), unchangedVault);
    assert.deepEqual(decode(cli(strictArgs)), { dryRun: false, ...firstStable });
    const writtenNotes = snapshot(join(fixedIdsVault, "working"));
    assert.deepEqual(decode(cli(strictArgs)), {
      ...firstStable, dryRun: false, imported: 0, skipped: 1, skippedExisting: 1,
    });
    assert.equal(snapshot(join(fixedIdsVault, "working")), writtenNotes);
    console.log("CLI required-ID import rejects unsafe repeats and preserves all note bytes on replay");

    // An unrelated duplicate must not block a unique promotion.
    assert.ok(cli(["promote", derived.frontmatter.id, "--dir", cliVault]).includes("Promoted"));
    const promoted = z.object({ frontmatter: z.object({
      tier: z.literal("procedural"), confidence: z.literal("high"), id: z.string(),
    }) }).parse(decode(cli(["show", derived.path, "--json", "--dir", cliVault])));
    assert.equal(promoted.frontmatter.id, derived.frontmatter.id);
    console.log("CLI promotion and missing/duplicate target checks passed");

    const repairVault = initVault(join(temporaryRoot, "doctor-malformed"));
    const validNote = addMemory(repairVault, {
      title: "Ceramic glaze notes", tier: "working", summary: "Synthetic project",
      links: [{ rel: "related", to: "missing-glaze" }],
    });
    const broken = join(repairVault.root, "working", "broken glaze.md");
    writeFileSync(broken, "---\ntitle: [synthetic-header-marker\n---\nsynthetic-body-marker\n");
    const repairBefore = snapshot(repairVault.root);
    const report = spawnSync(process.execPath, [CLI, "doctor", "--dir", repairVault.root], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(report.status, 1);
    assert.equal(report.stderr, "");
    const reportText = stripVTControlCharacters(report.stdout);
    assert.match(reportText, /Checked 2 memories/);
    assert.match(reportText, /"working\/broken glaze\.md" +could not read or parse note/);
    assert.match(reportText, /broken link → missing-glaze/);
    assert.doesNotMatch(reportText, /synthetic-header-marker|synthetic-body-marker|YAMLException/);
    assert.ok(!reportText.includes(repairVault.root));
    assert.equal(snapshot(repairVault.root), repairBefore);
    writeFileSync(broken, "---\nid: repair01\ntitle: Repaired test note\nsummary: Fixed header\n---\n");
    validNote.frontmatter.links = [];
    writeMemory(repairVault, validNote);
    assert.match(cli(["doctor", "--dir", repairVault.root]), /Checked 2 memories\.[\s\S]*No errors/);
    console.log("Doctor reports malformed note paths and continues without leaking parser snippets");

    const reinforceVault = initVault(join(temporaryRoot, "recall-reinforce"));
    const unique = addMemory(reinforceVault, {
      title: "Ceramic kiln sample one", tier: "working", body: "A synthetic firing record.",
    });
    unique.frontmatter.strength = 9;
    writeMemory(reinforceVault, unique);
    const duplicate = addMemory(reinforceVault, {
      title: "Ceramic kiln sample two", tier: "working", body: "A synthetic firing record.",
    });
    cpSync(duplicate.absPath, join(reinforceVault.root, "working", "synced copy.md"));
    // Include an unrelated indexed note so duplicate copies do not make
    // the query's document frequencies exceed the count of unique IDs.
    addMemory(reinforceVault, { title: "Garden notebook", tier: "working" });
    const reinforceQuery = ["recall", "ceramic kiln sample", "--json", "--dir", reinforceVault.root];
    assert.deepEqual(Recall.parse(decode(cli([...reinforceQuery, "--limit", "2"]))).map(hit => hit.id),
      [unique.frontmatter.id, duplicate.frontmatter.id]);
    // Warm the derived search index. A refused reinforcement must not change
    // either copy, the unique note ranked first, or the reinforcement run log.
    const beforeRecallBatch = snapshot(reinforceVault.root);
    const badBatch = spawnSync(process.execPath, [CLI, ...reinforceQuery, "--limit", "2", "--reinforce"], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    assert.equal(badBatch.status, 1);
    assert.equal(badBatch.stdout, "");
    assert.match(badBatch.stderr, /duplicate memory ID.*Nothing reinforced/);
    assert.doesNotMatch(badBatch.stderr, /Ceramic kiln|synced copy|at reinforce/);
    assert.equal(snapshot(reinforceVault.root), beforeRecallBatch);
    cli([...reinforceQuery, "--limit", "1", "--reinforce"]);
    const strengthened = Recall.parse(decode(cli([...reinforceQuery, "--limit", "1"])));
    assert.equal(strengthened[0]?.id, unique.frontmatter.id);
    assert.equal(strengthened[0]?.strength, 10);
    console.log("Recall reinforcement rejects duplicate IDs before writing any of a batch");

    const before = snapshot(starter);
    const postmortem = cli(["links", "b5c6d7e8", "--dir", starter]);
    assert.match(postmortem, /→ informed_by  b3c4d5e6/);
    assert.match(postmortem, /← extends  d1e2f3a4/);
    assert.match(cli(["doctor", "--dir", starter]), /Checked 14 memories\./);
    const decay = Decay.parse(decode(cli(["decay", "--json", "--dir", starter])));
    assert.equal(decay.applied, false);
    assert.equal(decay.deprecated, 0);
    const consolidation = Consolidation.parse(decode(cli(["consolidate", "--json", "--dir", starter])));
    assert.equal(consolidation.applied, false);
    assert.equal(consolidation.written, 0);
    assert.ok(consolidation.eligible > 0 && consolidation.clusters.length > 0);
    assert.equal(snapshot(starter), before, "Dry-run changed starter-vault files");
    console.log("Starter vault: 14 memories, integrity, clusters, and unchanged dry-runs passed");

    const scopedVault = initVault(join(temporaryRoot, "consolidation-scope"));
    for (const visibility of /** @type {const} */ (["private", "global", undefined])) {
      for (let i = 1; i <= 3; i++) {
        const source = addMemory(scopedVault, {
          title: `synthetic relay signal checksum ${i}`,
          tier: "episodic", scope: visibility ? "alpha" : undefined, visibility,
          body: `${visibility ?? "unscoped"} clock drift near the synthetic relay signal checksum`,
        });
        source.frontmatter.created = "2020-01-01";
        source.frontmatter.strength = 3;
        writeMemory(scopedVault, source);
      }
    }
    const scopedSummary = Consolidation.parse(decode(cli([
      "consolidate", "--json", "--apply", "--dir", scopedVault.root,
    ])));
    assert.equal(scopedSummary.written, 3);
    /** @param {string} query @param {string} [scope] */
    function scopedContext(query, scope) {
      return Context.parse(decode(cli([
        "context", query, "--tier", "semantic",
        ...(scope ? ["--scope", scope] : []), "--body", "--json", "--dir", scopedVault.root,
      ]))).text;
    }
    assert.match(scopedContext("private", "alpha"), /private clock drift/);
    assert.equal(scopedContext("private", "beta"), "");
    assert.match(scopedContext("global", "beta"), /global clock drift/);
    assert.match(scopedContext("unscoped", "beta"), /unscoped clock drift/);
    assert.match(scopedContext("private"), /private clock drift/);
    console.log("Consolidation: same-scope, other-scope, global and unscoped CLI context passed");

    const timedVault = initVault(join(temporaryRoot, "consolidation-validity"));
    const timed = [];
    for (const [i, valid_until] of [undefined, undefined, undefined, "2020-02-01", "2099-12-31"].entries()) {
      const source = addMemory(timedVault, {
        title: `synthetic telescope alignment observation ${i}`,
        tier: "episodic", valid_until,
        body: `synthetic telescope alignment notes ${valid_until ? "windowmarker" : "durablemarker"}`,
      });
      source.frontmatter.created = "2020-01-01";
      source.frontmatter.last_reinforced = "2020-01-01";
      source.frontmatter.strength = 3;
      writeMemory(timedVault, source);
      if (valid_until) timed.push(source);
    }
    const timedBefore = timed.map(note => readFileSync(note.absPath));
    for (const flags of [[], ["--apply"]]) {
      const result = Consolidation.parse(decode(cli([
        "consolidate", "--json", "--dir", timedVault.root, ...flags,
      ])));
      assert.equal(result.eligible, 3);
      assert.equal(result.clusters.length, 1);
      assert.equal(result.written, flags.length);
    }
    assert.deepEqual(timed.map(note => readFileSync(note.absPath)), timedBefore);
    const durable = Context.parse(decode(cli([
      "context", "synthetic telescope alignment", "--tier", "semantic", "--body", "--json", "--dir", timedVault.root,
    ])));
    assert.match(durable.text, /durablemarker/);
    assert.doesNotMatch(durable.text, /windowmarker/);
    const stillValid = Recall.parse(decode(cli([
      "recall", "windowmarker", "--as-of", "2026-01-01", "--json", "--dir", timedVault.root,
    ])));
    assert.deepEqual(stillValid.map(hit => hit.id), timed.slice(1).map(note => note.frontmatter.id));
    console.log("Dated observations stayed out of durable CLI consolidation");

    const historicalVault = initVault(join(temporaryRoot, "recall-creation-date"));
    /** @type {[string, string, string][]} */
    const datedNotes = [
      ["dated-old", "2020-01-01", "scopefinder"],
      ["dated-new", "2023-01-01", "scopefinder scopefinder scopefinder"],
    ];
    for (const [id, created, body] of datedNotes) {
      const note = addMemory(historicalVault, { id, title: id, tier: "semantic", body });
      note.frontmatter.created = created;
      note.frontmatter.last_reinforced = created;
      writeMemory(historicalVault, note);
    }
    /** @param {string[]} flags */
    function historicalIds(...flags) {
      return Recall.parse(decode(cli([
        "recall", "scopefinder", "--json", "--dir", historicalVault.root, ...flags,
      ]))).map(hit => hit.id);
    }
    assert.deepEqual(historicalIds("--as-of", "2019-12-31"), []);
    assert.deepEqual(historicalIds("--as-of", "2020-01-01", "--limit", "1"), ["dated-old"]);
    assert.deepEqual(historicalIds("--as-of", "2022-12-31", "--limit", "1"), ["dated-old"]);
    assert.deepEqual(historicalIds("--as-of", "2023-01-01").sort(), ["dated-new", "dated-old"]);
    assert.deepEqual(historicalIds().sort(), ["dated-new", "dated-old"]);
    console.log("As-of CLI recall excludes later-created notes before applying the limit");

    const stemDir = join(temporaryRoot, "stemming-vault");
    cli(["init", stemDir]);
    const stemNote = z.object({ id: z.string(), path: z.string() }).parse(decode(
      cli(["add", "--title", "Routing worksheets", "--json", "--dir", stemDir]),
    ));
    const stemVault = openVault(stemDir);
    const originalNote = readFileSync(join(stemDir, stemNote.path));
    /** @param {string} term */
    const stemSearch = (term) => z.array(z.object({ id: z.string() })).parse(decode(
      cli(["search", term, "--json", "--dir", stemDir]),
    )).map((hit) => hit.id);
    assert.deepEqual(stemSearch("rout"), [stemNote.id]);
    stemVault.config.search.stemming = false;
    saveConfig(stemVault.root, stemVault.config);
    assert.deepEqual(stemSearch("routing"), [stemNote.id]);
    assert.deepEqual(stemSearch("rout"), []);
    stemVault.config.search.stemming = true;
    saveConfig(stemVault.root, stemVault.config);
    assert.deepEqual(stemSearch("rout"), [stemNote.id]);
    assert.deepEqual(readFileSync(join(stemDir, stemNote.path)), originalNote);
    console.log("CLI search rebuilds the derived index on stemming changes without editing notes");

    cli(["init", mcpVault]);
    const query = "ceramic lighthouse";
    const rankedVault = openVault(mcpVault);
    const oversized = addMemory(rankedVault, {
      title: ("ceramic lighthouse ").repeat(25).trim(), tier: "semantic", type: "reference", importance: 10,
      summary: "Synthetic lighthouse exhibit details.",
    });
    const compact = addMemory(rankedVault, {
      title: "Lighthouse hours", tier: "semantic", summary: "Open on Saturdays.",
    });
    const budget = 100;
    const transport = new StdioClientTransport({
      command: process.execPath, args: [MCP, "--vault", mcpVault],
    });
    const client = new Client({ name: "engram-smoke", version: "0.0.0" });
    let connected = false;
    try {
      await client.connect(transport, { timeout: 10_000 });
      connected = true;
      const listed = await client.listTools(undefined, { timeout: 5_000 });
      assert.deepEqual(new Set(listed.tools.map((tool) => tool.name)), TOOLS);
      const remembered = await callTool(client, "engram_remember", {
        title: "MCP smoke memory", content: "A memory written through real MCP stdio.",
        tier: "episodic", importance: 6, summary: "MCP stdio smoke memory.",
      });
      const id = /as ([A-Za-z0-9_-]+) in /.exec(remembered)?.[1];
      assert.ok(id, "MCP remember omitted its memory ID");
      const invalidDate = ToolResult.parse(await client.callTool({
        name: "engram_recall", arguments: { query: "MCP smoke memory", as_of: "oops" },
      }, undefined, { timeout: 5_000 }));
      assert.equal(invalidDate.isError, true);
      assert.match(invalidDate.content[0]?.text ?? "", /YYYY-MM-DD/);
      assert.match(await callTool(client, "engram_recall", {
        query: "MCP smoke memory", as_of: "2000-01-01",
      }), /^No matches/);
      const recalled = await callTool(client, "engram_recall", { query: "MCP smoke memory" });
      assert.ok(recalled.includes("MCP smoke memory") && recalled.includes(id));
      assert.match(await callTool(client, "engram_context", {
        query: "MCP smoke memory", budget: 300,
      }), /MCP smoke memory/);
      for (const tool of ["engram_recall", "engram_context"]) {
        const match = { query: "MCP smoke memory", tier: "episodic", type: "note" };
        assert.ok((await callTool(client, tool, match)).includes(id));
        assert.match(await callTool(client, tool, { ...match, tier: "semantic" }), /^No /);
        assert.match(await callTool(client, tool, { ...match, type: "decision" }), /^No /);
      }
      assert.match(await callTool(client, "engram_reinforce", { id }), /strength 1/);
      assert.match(await callTool(client, "engram_recall", { query: "MCP smoke memory" }), /x1\)/);
      assert.match(await callTool(client, "engram_stats", {}), /^Vault: 4 memories/);
      const soft = await callTool(client, "engram_context", { query, budget });
      assert.ok(soft.includes(oversized.frontmatter.id), "Fixture did not rank its oversized memory first");
      assert.ok(Math.ceil(soft.length / 4) > budget);
      const strict = await callTool(client, "engram_context", { query, budget, strict_budget: true });
      assert.ok(!strict.includes(oversized.frontmatter.id), "Strict MCP context kept an oversized match");
      assert.match(strict, /^# Recalled memory for: ceramic lighthouse\n\n-/);
      assert.ok(strict.includes(compact.frontmatter.id), "Strict MCP context skipped the fitting match");
      assert.ok(Math.ceil(strict.length / 4) <= budget);
      const strictCli = cli(["context", query, "--strict-budget", "--budget", String(budget), "--dir", mcpVault]);
      assert.equal(strict, strictCli);
      const noFit = ToolResult.parse(await client.callTool({
        name: "engram_context", arguments: { query, budget, strict_budget: true, type: "reference" },
      }, undefined, { timeout: 5_000 }));
      assert.notEqual(noFit.isError, true);
      assert.deepEqual(noFit.content, [{ type: "text", text: "" }]);

      // Keep the same initialized MCP process running across completed CLI edits.
      const externalTitle = "Watercolor pamphlet";
      const externalBody = "The pamphlet is in the green cabinet.";
      const createExternal = () => cli([
        "add", "--title", externalTitle, "--body", externalBody, "--dir", mcpVault,
      ]);
      const externalHits = () => Recall.parse(decode(cli([
        "recall", externalTitle, "--json", "--dir", mcpVault,
      ])));
      createExternal();
      const [external] = externalHits();
      assert.ok(external);
      assert.ok((await callTool(client, "engram_context", { query: externalTitle })).includes(external.id));
      assert.ok((await callTool(client, "engram_recall", { query: externalTitle })).includes(external.id));
      assert.match(await callTool(client, "engram_stats", {}), /^Vault: 5 memories/);

      cli(["reinforce", external.id, "--dir", mcpVault]);
      assert.match(await callTool(client, "engram_reinforce", { id: external.id }), /strength 2/);
      assert.equal(externalHits()[0]?.strength, 2);

      const path = z.object({ path: z.string() }).parse(decode(cli([
        "show", external.id, "--json", "--dir", mcpVault,
      ]))).path;
      const note = join(mcpVault, path);
      // A file sync can replace the bytes and preserve mtime, even at equal size.
      const savedMtime = new Date("2024-01-01T00:00:00Z");
      utimesSync(note, savedMtime, savedMtime);
      assert.ok((await callTool(client, "engram_recall", { query: "green cabinet" })).includes(external.id));
      const beforeSync = statSync(note);
      const synced = note + ".sync";
      const oldText = readFileSync(note, "utf8");
      const newText = oldText.replace("green cabinet", "blue cupboard");
      assert.notEqual(newText, oldText);
      writeFileSync(synced, newText, "utf8");
      utimesSync(synced, savedMtime, savedMtime);
      renameSync(synced, note);
      assert.equal(statSync(note).size, beforeSync.size);
      assert.equal(statSync(note).mtimeMs, beforeSync.mtimeMs);
      const cliSync = Recall.parse(decode(cli(["recall", "blue cupboard", "--json", "--dir", mcpVault])));
      assert.equal(cliSync[0]?.id, external.id);
      assert.match(await callTool(client, "engram_recall", { query: "green cabinet" }), /^No matches/);
      assert.ok((await callTool(client, "engram_context", { query: "blue cupboard" })).includes(external.id));
      assert.equal(readFileSync(note, "utf8"), newText);
      const duplicatePath = join(mcpVault, "working", "synced copy.md");
      cpSync(note, duplicatePath);
      const mcpBefore = snapshot(mcpVault);
      const refused = ToolResult.parse(await client.callTool({
        name: "engram_reinforce", arguments: { id: external.id },
      }, undefined, { timeout: 5_000 }));
      assert.equal(refused.isError, true);
      assert.match(refused.content[0]?.text ?? "", /duplicate memory ID.*Nothing reinforced/);
      assert.equal(snapshot(mcpVault), mcpBefore);
      rmSync(duplicatePath);

      renameSync(note, note + ".bak");
      assert.match(await callTool(client, "engram_reinforce", { id: external.id }), /^No memory with id /);
      assert.equal(existsSync(note), false, "MCP reinforcement restored a removed note");
      assert.match(await callTool(client, "engram_recall", { query: externalTitle }), /^No matches/);
      assert.match(await callTool(client, "engram_stats", {}), /^Vault: 4 memories/);

      createExternal();
      const [replacement] = externalHits();
      assert.ok(replacement && replacement.id !== external.id);
      const deduped = await callTool(client, "engram_remember", { title: externalTitle, content: externalBody });
      assert.ok(deduped.includes(replacement.id));
      assert.equal(externalHits().length, 1);
      const damaged = addMemory(openVault(mcpVault), {
        title: "Porcelain encoding fixture", body: "Fictional workshop body", tier: "working",
      });
      writeFileSync(damaged.absPath, Buffer.concat([readFileSync(damaged.absPath), Buffer.from([0xff]), Buffer.from("\n")]));
      assert.match(await callTool(client, "engram_recall", { query: "porcelain encoding" }), /Porcelain encoding fixture/);
      const beforeDamagedReinforcement = snapshot(mcpVault);
      const damagedDecoded = z.object({ body: z.string() }).parse(decode(cli([
        "show", damaged.frontmatter.id, "--dir", mcpVault, "--json",
      ]))).body;
      for (const [name, args] of [
        ["engram_reinforce", { id: damaged.frontmatter.id }],
        ["engram_remember", { title: "Porcelain encoding fixture", content: damagedDecoded }],
      ]) {
        const refusal = ToolResult.parse(await client.callTool({
          name: String(name), arguments: /** @type {Record<string, unknown>} */ (args),
        }, undefined, { timeout: 5000 }));
        assert.equal(refusal.isError, true);
        const message = refusal.content[0]?.text ?? "";
        assert.match(message, /not valid UTF-8.*Nothing reinforced/);
        assert.doesNotMatch(message, /Porcelain encoding|Fictional workshop body/);
        assert.equal(snapshot(mcpVault), beforeDamagedReinforcement);
      }


    } finally {
      await (connected ? client.close() : transport.close());
    }
    console.log("MCP stdio initialize, tool discovery, and all five tools passed");

    const server = createServer(openVault(panelVault), {
      staticDir: join(ROOT, "packages", "panel", "dist"),
    });
    try {
      const port = await listen(server);
      const base = "http://127.0.0.1:" + port + "/";
      const index = await (await get(base)).text();
      assert.match(index, /<title>Engram<\/title>/);
      const assetPath = /(?:src|href)="([^"]*assets\/[^"]+\.js)"/.exec(index)?.[1];
      assert.ok(assetPath, "Panel index omitted its built JavaScript asset");
      const asset = await get(new URL(assetPath, base).href);
      assert.match(asset.headers.get("content-type") ?? "", /javascript/);
      assert.ok((await asset.text()).length > 0);
      const stats = Stats.parse(await (await get(base + "api/stats")).json());
      assert.equal(stats.total, 14);
      cli(["import", numericInput, "--dir", panelVault, "--require-ids"]);
      for (const [id, title] of [
        ["9007199254740992", "Ceramic sample A"], ["9007199254740993", "Ceramic sample B"],
      ]) {
        const detail = await get(base + "api/memories/" + id);
        assert.deepEqual(z.object({ id: z.string(), title: z.string() }).parse(await detail.json()),
          { id, title });
      }

      const panelNote = addMemory(openVault(panelVault), { title: "Panel rehearsal note", body: "Original panel body", tier: "working" });
      const copyPath = "working/panel rehearsal copy.md";
      const panelCopy = join(panelVault, copyPath);
      const copy = readFileSync(panelNote.absPath, "utf8")
        .replace("Panel rehearsal note", "Copied rehearsal note").replace("Original panel body", "Copied panel body");
      writeFileSync(panelCopy, copy);
      const panelBefore = snapshot(panelVault);
      const url = base + "api/memories/" + encodeURIComponent(panelNote.frontmatter.id);
      const bound = (/** @type {string} */ endpoint, /** @type {string} */ path) => endpoint + "?" + new URLSearchParams({ path });
      const signal = AbortSignal.timeout(10_000);
      assert.equal((await fetch(url, { signal })).status, 409);
      for (const [relativePath, expected] of [[panelNote.path, "Original panel body"], [copyPath, "Copied panel body"]]) {
        assert.ok(relativePath && expected);
        const response = await get(bound(url, relativePath));
        assert.deepEqual(z.object({ path: z.string(), body: z.string(), ambiguousId: z.literal(true) }).parse(await response.json()),
          { path: relativePath, body: expected, ambiguousId: true });
        assert.match(cli(["show", relativePath, "--dir", panelVault]), new RegExp(expected));
        const blocked = await fetch(bound(url + "/reinforce", relativePath), { method: "POST", signal });
        assert.equal(blocked.status, 409);
      }
      const conflict = await fetch(url + "/reinforce", { method: "POST", signal });
      assert.equal(conflict.status, 409);
      const body = z.object({ error: z.string() }).parse(await conflict.json());
      assert.match(body.error, /duplicate memory ID.*Nothing reinforced/);
      assert.equal(snapshot(panelVault), panelBefore);

      const assertStale = async () => {
        const before = snapshot(panelVault);
        assert.equal((await fetch(bound(url, copyPath), { signal })).status, 409);
        assert.equal((await fetch(bound(url + "/reinforce", copyPath), { method: "POST", signal })).status, 409);
        assert.equal(snapshot(panelVault), before);
      };
      rmSync(panelCopy);
      await assertStale();
      writeFileSync(panelCopy, copy.replace(panelNote.frontmatter.id, "fictional-replacement-id"));
      await assertStale();
      assert.equal((await get(url)).status, 200);
      const done = await fetch(bound(url + "/reinforce", panelNote.path), { method: "POST", signal });
      assert.equal(done.status, 200);
      const updated = z.object({ strength: z.number() }).parse(await done.json());
      assert.equal(updated.strength, 1);

    } finally {
      await closeServer(server);
    }
    console.log("Panel HTML, built JavaScript, and 14-memory HTTP response passed");
    const filterVault = join(temporaryRoot, "panel-type-filter");
    cli(["init", filterVault]);
    const filterInput = join(temporaryRoot, "panel-type-filter.jsonl");
    const rareType = "rehearsal-only";
    const rareTitle = "Z rehearsal note";
    writeFileSync(filterInput, Array.from({ length: 501 }, (_, i) => JSON.stringify({
      id: "rehearsal-filler-" + i, title: "A rehearsal note " + i, type: "note", tier: "working",
    })).join("\n") + "\n");
    cli(["import", filterInput, "--dir", filterVault, "--require-ids"]);
    const filterServer = createServer(openVault(filterVault));
    try {
      const base = "http://127.0.0.1:" + await listen(filterServer) + "/api/memories?";
      // The running panel must discover a custom type added from a separate process.
      await get(base + "limit=1");
      cli(["add", "--title", rareTitle, "--type", rareType, "--tier", "working", "--dir", filterVault]);
      const before = snapshot(filterVault);
      const row = z.object({ title: z.string(), type: z.string() });
      const legacy = z.array(row).parse(await (await get(base + "sort=title&limit=500")).json());
      assert.equal(legacy.length, 500);
      assert.ok(legacy.every((entry) => entry.type !== rareType));
      const page = z.object({ rows: z.array(row), types: z.array(z.string()) }).strict();
      const defaultPage = page.parse(await (await get(base + "include=types&sort=title&limit=500")).json());
      assert.deepEqual(defaultPage.rows, legacy);
      assert.ok(defaultPage.types.includes(rareType));
      const filters = "include=types&sort=title&limit=1&type=" + rareType;
      const matching = page.parse(await (await get(base + filters + "&tier=working&status=active&q=rehearsal")).json());
      assert.deepEqual(matching.rows, [{ title: rareTitle, type: rareType }]);
      assert.deepEqual(matching.types, defaultPage.types);
      for (const excludedBy of ["tier=episodic", "status=deprecated", "q=unknown rehearsal"]) {
        const empty = page.parse(await (await get(base + filters + "&" + excludedBy)).json());
        assert.deepEqual(empty.rows, []);
        assert.deepEqual(empty.types, defaultPage.types);
      }
      const pagedRow = z.object({ path: z.string(), title: z.string(), type: z.string() });
      const paged = z.object({
        rows: z.array(pagedRow), types: z.array(z.string()), total: z.number(), offset: z.number(),
      }).strict();
      const set = "include=page&sort=strength&limit=500&type=note&tier=working&status=active&q=rehearsal";
      const first = paged.parse(await (await get(base + set)).json());
      const last = paged.parse(await (await get(base + set + "&offset=500")).json());
      assert.equal(first.total, 501);
      assert.equal(first.offset, 0);
      assert.equal(first.rows.length, 500);
      assert.equal(last.total, 501);
      assert.equal(last.offset, 500);
      assert.equal(last.rows.length, 1);
      const paths = [...first.rows, ...last.rows].map(({ path }) => path);
      assert.equal(new Set(paths).size, 501);
      assert.deepEqual(paths, paths.slice().sort(), "Exact path breaks equal strength ties across pages");
      assert.deepEqual(last.types, defaultPage.types);
      assert.deepEqual(paged.parse(await (await get(base + set + "&offset=9999")).json()), last);
      const emptyPage = paged.parse(await (await get(base +
        "include=page&type=none&offset=500")).json());
      assert.deepEqual(emptyPage, { rows: [], types: defaultPage.types, total: 0, offset: 0 });
      for (const bad of ["limit=0", "limit=501", "limit=1.5", "offset=-1", "offset=9007199254740992"]) {
        assert.equal((await fetch(base + "include=page&" + bad, { signal: AbortSignal.timeout(5000) })).status, 400);
      }
      assert.equal(snapshot(filterVault), before, "Panel type filtering modified vault files");
    } finally {
      await closeServer(filterServer);
    }
    console.log("Panel filters by the whole vault before its row limit, without modifying any notes");

    const consolidateVault = initVault(join(temporaryRoot, "consolidate-conflict"));
    /** @type {Map<string, string>} */
    const sources = new Map();
    for (const [scope, topic] of [["pottery", "Kiln glaze firing"], ["music", "Guitar rehearsal rhythm"]]) {
      for (let n = 0; n < 3; n++) {
        const memory = addMemory(consolidateVault, {
          title: topic + " " + n, body: topic + " observation", tier: "episodic", scope,
        });
        memory.frontmatter.created = "2020-01-01";
        memory.frontmatter.strength = 3;
        writeMemory(consolidateVault, memory);
        sources.set(memory.frontmatter.id, memory.path);
      }
    }
    const consolidateArgs = ["consolidate", "--json", "--dir", consolidateVault.root];
    const dry = z.object({ clusters: z.array(z.object({ sourceIds: z.array(z.string()) })) })
      .parse(decode(cli(consolidateArgs)));
    assert.equal(dry.clusters.length, 2);
    const laterSource = dry.clusters[1]?.sourceIds[0];
    assert.ok(laterSource);
    const chosenPath = sources.get(laterSource);
    assert.ok(chosenPath);
    const unrelated = addMemory(consolidateVault, {
      title: "Unrelated procedural rehearsal", tier: "procedural", scope: "elsewhere",
    });
    const copyPath = join(consolidateVault.root, "procedural", "manual-copy.md");
    const unrelatedText = readFileSync(unrelated.absPath, "utf8");
    writeFileSync(copyPath, unrelatedText.replace(unrelated.frontmatter.id, laterSource));
    const beforeConflict = snapshot(consolidateVault.root);
    for (const flags of [[], ["--apply"]]) {
      const blocked = spawnSync(process.execPath, [CLI, ...consolidateArgs, ...flags], {
        cwd: ROOT, encoding: "utf8", timeout: 15_000, windowsHide: true,
      });
      assert.equal(blocked.status, 1);
      assert.equal(blocked.stdout, "");
      assert.match(blocked.stderr, /duplicate memory ID.*Nothing written/);
      for (const text of [laterSource, chosenPath, copyPath, unrelated.frontmatter.title]) {
        assert.ok(!blocked.stderr.includes(text), "consolidation error disclosed fixture content");
      }
      assert.equal(snapshot(consolidateVault.root), beforeConflict, "ambiguous later cluster changed vault");
    }
    const consolidationServer = createServer(openVault(consolidateVault.root));
    try {
      const base = "http://127.0.0.1:" + await listen(consolidationServer) + "/api/ops/consolidate";
      for (const apply of [false, true]) {
        const result = await fetch(base, { method: "POST", body: JSON.stringify({ apply }), signal: AbortSignal.timeout(5_000) });
        assert.equal(result.status, 409);
        const { error } = z.object({ error: z.string() }).parse(await result.json());
        assert.match(error, /duplicate memory ID.*Nothing written/);
        assert.ok(!error.includes(laterSource));
        assert.equal(snapshot(consolidateVault.root), beforeConflict);
      }
    } finally {
      await closeServer(consolidationServer);
    }
    // Now the only duplicate is not eligible or selected.
    writeFileSync(copyPath, unrelatedText);
    const cleanApply = Consolidation.parse(decode(cli([...consolidateArgs, "--apply"])));
    assert.equal(cleanApply.written, 2);
    for (const filepath of sources.values()) {
      assert.match(cli(["show", filepath, "--dir", consolidateVault.root]), /^status: consolidated$/m);
    }
    assert.equal(readFileSync(copyPath, "utf8"), unrelatedText);
    assert.equal(readFileSync(unrelated.absPath, "utf8"), unrelatedText);
    console.log("CLI and panel consolidation refuse ambiguous later clusters before any write");

    const decayVault = initVault(join(temporaryRoot, "panel-decay-preview"));
    const decayInput = join(temporaryRoot, "decay-import.jsonl");
    /** @param {string} id */
    function importOld(id) {
      writeFileSync(decayInput, JSON.stringify({
        id, title: "Synthetic " + id, body: "Note marker, not a diagnostic.",
        created: "2001-01-01", last_reinforced: "2001-01-01", importance: 1,
      }) + "\n");
      cli(["import", decayInput, "--dir", decayVault.root, "--require-ids"]);
    }
    importOld("first");
    const decayServer = createServer(decayVault);
    try {
      const url = "http://127.0.0.1:" + await listen(decayServer) + "/api/ops/decay";
      /** @param {object} body */
      const post = (body) => fetch(url, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
      const previewRow = z.object({
        id: z.string(), path: z.string(), title: z.string(), tier: z.string(), forgettable: z.boolean(),
      });
      const summary = z.object({ deprecated: z.number(), rows: z.array(previewRow) });
      async function preview() {
        const response = await post({ apply: false });
        assert.equal(response.status, 200);
        return summary.parse(await response.json()).rows.filter(row => row.forgettable)
          .map(({ id, path, title, tier }) => ({ id, path, title, tier }));
      }
      const first = await preview();
      assert.deepEqual(first.map(row => row.id), ["first"]);
      // Replace the reviewed candidate via independent CLI commands, with no
      // change in the number of forgettable notes.
      cli(["reinforce", "first", "--dir", decayVault.root]);
      importOld("second");
      const before = snapshot(decayVault.root);
      const stale = await post({ apply: true, expected: first });
      assert.equal(stale.status, 409);
      assert.match(z.object({ error: z.string() }).parse(await stale.json()).error, /new dry run.*Nothing deprecated/);
      assert.equal(snapshot(decayVault.root), before);
      const current = await preview();
      assert.deepEqual(current.map(row => row.id), ["second"]);
      const wrongTitle = await post({ apply: true, expected: current.map(row => ({ ...row, title: "Different" })) });
      assert.equal(wrongTitle.status, 409);
      const invalid = await post({ apply: true, expected: null });
      assert.equal(invalid.status, 400);
      assert.equal(snapshot(decayVault.root), before);
      const accepted = await post({ apply: true, expected: current });
      assert.equal(accepted.status, 200);
      assert.equal(summary.parse(await accepted.json()).deprecated, 1);
      for (const [id, status] of [["first", "active"], ["second", "deprecated"]]) {
        assert.ok(id && status);
        const show = z.object({ frontmatter: z.object({ status: z.string() }) });
        assert.equal(show.parse(decode(cli(["show", id, "--dir", decayVault.root, "--json"]))).frontmatter.status, status);
      }
      importOld("legacy");
      const legacy = await post({ apply: true });
      assert.equal(legacy.status, 200);
      assert.equal(summary.parse(await legacy.json()).deprecated, 1);
    } finally {
      await closeServer(decayServer);
    }
    console.log("Panel decay refuses stale previews after CLI edits and accepts a fresh review");
    console.log("Engram smoke passed");
  } finally {
    assert.equal(dirname(resolve(temporaryRoot)), tempParent);
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("Engram smoke failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
