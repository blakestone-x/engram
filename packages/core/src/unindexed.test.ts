import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { cleanupTempDirs, makeTempVault } from "./_testutil.js";
import { doctor } from "./doctor.js";
import { checkUnindexed } from "./unindexed.js";

afterEach(cleanupTempDirs);

const note = "---\nid: sample-id\ntitle: Private title\ntier: sematic\n---\nPrivate text";

it("reports only paths and both kinds of ID collision, independent of scan order", () => {
  const vault = makeTempVault();
  mkdirSync(join(vault.root, "archive", "nested"), { recursive: true });
  writeFileSync(join(vault.root, "archive/nested/a.md"), note.replaceAll("\n", "\r\n"));
  writeFileSync(join(vault.root, "sematic.md"), note);
  writeFileSync(join(vault.root, "semantic/b.md"), note.replace("sematic", "semantic"));
  writeFileSync(join(vault.root, "other.md"), note.replace("sample-id", "distinct"));
  expect(doctor(vault)).toMatchObject({ ok: true, checked: 1 });
  const report = checkUnindexed(vault);
  expect(report).toMatchObject({ ok: false, checked: 4 });
  const output = JSON.stringify(report.issues);
  for (const path of ["archive/nested/a.md", "sematic.md", "semantic/b.md", "other.md"]) {
    expect(output).toContain(path);
  }
  expect(output).toContain("duplicate ID with note in a tier folder");
  expect(output).toContain("duplicate ID among");
  expect(output).not.toMatch(/Private|sample-id|distinct/);
  expect(doctor(vault)).toMatchObject({ ok: true, checked: 1 });
});

it("does not infer missing fields or flag ordinary Markdown, backups with valid tiers or hidden paths", () => {
  const vault = makeTempVault();
  mkdirSync(join(vault.root, ".hidden"));
  writeFileSync(join(vault.root, ".hidden/test.md"), note);
  writeFileSync(join(vault.root, ".hidden.md"), note);
  const ignored = [
    "No YAML", note.replace("tier: sematic", ""), note.replace("sematic", "working"),
    note.replace("sample-id", ""), note.replace("Private title", ""), note.replace("sematic", "["),
  ];
  ignored.forEach((raw, i) => writeFileSync(join(vault.root, i + ".md"), raw));
  expect(checkUnindexed(vault)).toEqual({ ok: true, checked: ignored.length, issues: [] });
});

it.skipIf(process.platform === "win32")("skips file and directory symlinks", () => {
  const vault = makeTempVault();
  const target = join(vault.root, ".source.md");
  writeFileSync(target, note);
  symlinkSync(target, join(vault.root, "linked.md"));
  symlinkSync(vault.root, join(vault.root, "loop"));
  expect(checkUnindexed(vault)).toEqual({ ok: true, checked: 0, issues: [] });
});

it.skipIf(process.platform === "win32")("quotes each path separately in stable order", () => {
  const vault = makeTempVault();
  const paths = ["z, copy.md", "a\nfile.md"];
  for (const path of paths) writeFileSync(join(vault.root, path), note);
  const report = checkUnindexed(vault);
  expect(report.issues[0]?.memory).toBe('"a\\nfile.md", "z, copy.md"');
});
