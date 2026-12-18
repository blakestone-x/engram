import { rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { doctor } from "./doctor.js";
import { serializeMemory } from "./frontmatter.js";
import { addMemory, writeMemory } from "./vault.js";
import { cleanupTempDirs, makeFrontmatter, makeTempVault } from "./_testutil.js";

afterEach(cleanupTempDirs);

describe("doctor", () => {
  it("a clean vault yields ok=true with no errors", () => {
    const vault = makeTempVault();
    addMemory(vault, {
      title: "Healthy memory",
      tier: "semantic",
      type: "note",
      summary: "all fields present",
    });
    const report = doctor(vault);
    expect(report.ok).toBe(true);
    expect(report.issues.filter((i) => i.level === "error")).toHaveLength(0);
  });

  it("identifies every file sharing an ID without printing note content", () => {
    const vault = makeTempVault();
    const fm = makeFrontmatter({ id: "shared01", tier: "semantic", summary: "present" });
    const files = ["original.md", "copy one.md", "copy two.md"];
    for (const file of files) {
      writeFileSync(join(vault.root, "semantic", file), serializeMemory(fm, "private body"));
    }

    const report = doctor(vault);
    expect(report.ok).toBe(false);
    const errors = report.issues.filter((issue) => issue.level === "error");
    expect(errors).toHaveLength(2);
    const messages = errors.map((issue) => issue.message).join("\n");
    for (const file of files) expect(messages).toContain(`"semantic/${file}"`);
    expect(messages).not.toContain(vault.root);
    expect(messages).not.toContain("private body");
  });

  it("reports an inaccessible tier and still checks available notes", () => {
    const vault = makeTempVault();
    addMemory(vault, { title: "Still checked", tier: "semantic", summary: "present" });
    rmdirSync(join(vault.root, "working"));
    writeFileSync(join(vault.root, "working"), "not a directory");
    rmdirSync(join(vault.root, "episodic")); // missing empty tiers are allowed

    const report = doctor(vault);
    expect(report).toEqual({
      checked: 1,
      issues: [{ level: "error", memory: '"working"', message: "could not scan directory" }],
      ok: false,
    });
  });

  it("a broken link yields an error and ok=false", () => {
    const vault = makeTempVault();
    const m = addMemory(vault, { title: "Has a dangling link", tier: "semantic", summary: "s" });
    m.frontmatter.links = [{ to: "does-not-exist", rel: "related" }];
    writeMemory(vault, m);

    const report = doctor(vault);
    expect(report.ok).toBe(false);
    expect(
      report.issues.some((i) => i.level === "error" && /broken link/.test(i.message)),
    ).toBe(true);
  });

  it("a tier-dir / frontmatter mismatch yields a warn (not an error)", () => {
    const vault = makeTempVault();
    // Frontmatter says semantic, but the file lives in episodic/.
    const fm = makeFrontmatter({
      id: "mismatch01",
      title: "Misfiled memory",
      tier: "semantic",
      summary: "present",
    });
    writeFileSync(join(vault.root, "episodic", "misfiled.md"), serializeMemory(fm, "body"), "utf8");

    const report = doctor(vault);
    expect(report.ok).toBe(true); // mismatch is only a warning
    expect(
      report.issues.some((i) => i.level === "warn" && /tier is semantic/.test(i.message)),
    ).toBe(true);
  });
});
