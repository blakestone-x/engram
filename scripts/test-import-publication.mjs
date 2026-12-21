// Real CLI with local synthetic fault injection: no server or provider.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../packages/cli/dist/index.js", import.meta.url));
const first = { title: "Fictional first", body: "Workshop handoff." };
const second = { id: "second", title: "Fictional second", body: "Synthetic stage fault marker" };
const external = '---\nid: "second"\ntitle: Separate editor\ntier: working\n---\nIndependent bytes.\n';

function fixture(t, stableIds = false) {
  const home = mkdtempSync(join(tmpdir(), "engram-publish-"));
  const vault = join(home, "vault");
  const working = join(vault, "working");
  const manifest = join(home, "fictional.jsonl");
  const preload = join(home, "fault.cjs");
  const independent = join(working, "independent.md");
  const latePath = join(working, "fictional-second-second.md");
  const existing = join(working, "existing.md");
  const residue = "Separate scratch bytes.";
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    NO_COLOR: "1", FORCE_COLOR: "0",
    // Keep the fixture environment free of provider keys, while retaining
    // the Windows system directory when the inherited process exposes it.
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function run(args, fault) {
    const result = spawnSync(process.execPath, [...(fault ? ["--require", preload] : []), cli, ...args], {
      cwd: home, env: { ...env, ...(fault ? { FIXTURE_FAULT: fault } : {}) },
      encoding: "utf8", timeout: 15000,
    });
    assert.ifError(result.error);
    return result;
  }
  assert.equal(run(["init", vault]).status, 0);
  const original = '---\nid: "existing"\ntitle: Keep old note\ntier: working\n---\nFictional prior bytes.\n';
  writeFileSync(existing, original);
  const firstRow = stableIds ? { id: "first", ...first } : first;
  writeFileSync(manifest, [firstRow, second].map(value => JSON.stringify(value)).join("\n"));
  writeFileSync(preload, `
    const fs = require("node:fs");
    const mode = process.env.FIXTURE_FAULT;
    const write = fs.writeFileSync;
    const open = fs.openSync;
    const rename = fs.renameSync;
    fs.writeFileSync = (target, data, ...args) => {
      if (typeof data === "string" && data.includes("Synthetic stage fault marker")) {
        if (mode === "short") {
          write(target, data.slice(0, 20), ...args);
          throw Object.assign(new Error("synthetic unsanitized storage detail"), {code:"ENOSPC"});
        }
        if (mode === "appearing-id") write(${JSON.stringify(independent)}, ${JSON.stringify(external)});
        if (mode === "appearing-path") {
          write(${JSON.stringify(latePath)}, ${JSON.stringify(external.replace('"second"', '"third"'))});
        }
      }
      return write(target, data, ...args);
    };
    fs.openSync = (target, flags, ...args) => {
      if (mode === "stage-collision" && flags === "wx" && String(target).includes(".engram-import-")) {
        write(target, ${JSON.stringify(residue)});
      }
      return open(target, flags, ...args);
    };
    fs.renameSync = (source, target) => {
      if (mode === "publish" && String(target).endsWith("fictional-second-second.md")) {
        throw Object.assign(new Error("synthetic unsanitized storage detail"), {code:"EACCES"});
      }
      return rename(source, target);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const apply = (fault, extra = []) => run(["import", manifest, "--dir", vault, "--json", ...extra], fault);
  const files = () => readdirSync(working).sort();
  const importedFirst = () => files().filter(name => name.startsWith("fictional-first-") && name.endsWith(".md"));
  const temporary = () => files().filter(name => name.endsWith(".tmp"));
  function refused(result, diagnostic) {
    assert.equal(result.status, 1, result);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
    for (const hidden of [home, first.body, second.body, "synthetic unsanitized storage detail"]) {
      assert.ok(!result.stderr.includes(hidden), result.stderr);
    }
    assert.equal(readFileSync(existing, "utf8"), original);
  }
  return { apply, refused, files, temporary, importedFirst, working, independent, latePath, residue };
}

test("second short write publishes zero notes and clean retry does not duplicate generated IDs", t => {
  const f = fixture(t);
  const before = f.files();
  const preview = f.apply("short", ["--dry-run"]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout), {
    dryRun: true, imported: 2, skipped: 0, skippedExisting: 0,
    skippedRepeated: 0, generatedIds: 1, suffixedPaths: 0,
  });
  assert.deepEqual(f.files(), before, "preview is read-only");
  const failed = f.apply("short");
  assert.deepEqual(f.importedFirst(), [], "the first generated-ID note must not become visible after a staging fault");
  f.refused(failed, /Import stage failed: 0 of 2 planned notes published/);
  assert.deepEqual(f.files(), before);
  const retry = f.apply();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).imported, 2);
  assert.equal(f.importedFirst().length, 1);
  assert.deepEqual(f.temporary(), []);
});

test("final rename failure reports the exact published count and cleans the unpublished stage", t => {
  const f = fixture(t);
  f.refused(f.apply("publish"), /Import publish failed: 1 of 2 planned notes published.*avoid duplicates/);
  assert.equal(f.importedFirst().length, 1);
  assert.equal(f.files().includes("fictional-second-second.md"), false);
  assert.deepEqual(f.temporary(), []);
});

test("a stable-ID bundle resumes a partial publication without duplicating the committed note", t => {
  const f = fixture(t, true);
  f.refused(f.apply("publish", ["--require-ids"]), /Import publish failed: 1 of 2 planned notes published/);
  const retry = f.apply(undefined, ["--require-ids"]);
  assert.equal(retry.status, 0, retry.stderr);
  const { imported, skippedExisting } = JSON.parse(retry.stdout);
  assert.deepEqual({ imported, skippedExisting }, { imported: 1, skippedExisting: 1 });
  assert.equal(f.importedFirst().length, 1);
  assert.deepEqual(f.temporary(), []);
});

for (const condition of ["id", "path"]) test(`a late ${condition} refuses the batch without replacing or duplicating notes`, t => {
  const f = fixture(t);
  f.refused(f.apply("appearing-" + condition), /Import publish failed: 0 of 2 planned notes published/);
  assert.equal(f.importedFirst().length, 0);
  assert.equal(readFileSync(condition === "id" ? f.independent : f.latePath, "utf8"),
    condition === "id" ? external : external.replace('"second"', '"third"'));
  assert.deepEqual(f.temporary(), []);
});

test("an exclusively staged name collision does not clean up a file Engram doesn't own", t => {
  const f = fixture(t);
  f.refused(f.apply("stage-collision"), /Import stage failed: 0 of 2 planned notes published/);
  assert.equal(f.importedFirst().length, 0);
  assert.equal(f.temporary().length, 1);
  const path = join(f.working, f.temporary()[0]);
  assert.ok(existsSync(path));
  assert.equal(readFileSync(path, "utf8"), f.residue);
});
