// Actual compiled Engram CLI and panel API; only synthetic temporary vaults.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer, openVault } from "../packages/core/dist/index.js";

const cli = fileURLToPath(new URL("../packages/cli/dist/index.js", import.meta.url));
const secret = "Fictional body marker, never in the error";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "engram-decay-source-"));
  const root = join(home, "vault");
  const log = join(root, ".engram", "runs", "runs.jsonl");
  const paths = ["a", "b", "still-active"].map(id => join(root, "working", id + ".md"));
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    NO_COLOR: "1", FORCE_COLOR: "0",
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: "utf8", timeout: 12000 });
    assert.ifError(result.error);
    return result;
  }
  assert.equal(run("init", root).status, 0);
  function put(index, damaged) {
    const id = ["a", "b", "still-active"][index];
    const frontmatter = `---\nid: "${id}"\ntitle: Synthetic ${id}\ntier: working\nimportance: ${index === 2 ? 10 : 1}\ncreated: '2001-01-01'\nlast_reinforced: '2001-01-01'\n---\n${secret} `;
    writeFileSync(paths[index], Buffer.concat([Buffer.from(frontmatter), Buffer.from([damaged ? 0xff : 0x3f, 10])]));
  }
  put(0, false);
  put(1, false);
  put(2, true); // Not a candidate, even when the others successfully apply.
  const snapshot = () => ({
    notes: paths.map(path => readFileSync(path)),
    log: existsSync(log) ? readFileSync(log) : null,
  });
  const decay = (...flags) => run("decay", "--dir", root, "--json", ...flags);
  const jsonOk = (result) => {
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const notDisclosed = (message) => {
    assert.match(message, /not valid UTF-8.*Nothing deprecated/);
    assert.ok(!message.includes(home) && !message.includes(secret), message);
  };
  return { root, put, snapshot, decay, jsonOk, notDisclosed };
}

test("CLI decay refuses selected damaged bytes before rewriting a valid sibling or logging", t => {
  const f = fixture(t);
  f.put(1, true);
  const before = f.snapshot();
  const preview = f.jsonOk(f.decay());
  assert.equal(preview.forgettable, 2);
  assert.equal(preview.deprecated, 0);
  assert.deepEqual(f.snapshot(), before);
  const refused = f.decay("--apply");
  assert.deepEqual(f.snapshot(), before, "failed preflight must preserve every note and the run log");
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(refused.stdout, "");
  f.notDisclosed(refused.stderr);

  f.put(1, false);
  assert.equal(f.jsonOk(f.decay("--apply")).deprecated, 2);
  const after = f.snapshot();
  for (const note of after.notes.slice(0, 2)) {
    assert.match(note.toString("utf8"), /status: deprecated/);
    assert.ok(note.includes(Buffer.from(secret)));
  }
  assert.deepEqual(after.notes[2], before.notes[2], "noncandidate damage is not rewritten");
  assert.equal(after.log.toString("utf8").trim().split("\n").filter(line => JSON.parse(line).kind === "decay").length, 1);
});

test("panel apply catches bad source bytes introduced after review without consuming the plan", async t => {
  const f = fixture(t);
  const server = createServer(openVault(f.root));
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/ops/decay`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  async function preview() {
    const response = await post({ apply: false });
    assert.equal(response.status, 200);
    const { rows, deprecated } = await response.json();
    assert.equal(deprecated, 0);
    return rows.filter(row => row.forgettable).map(({ id, path, title, tier }) => ({ id, path, title, tier }));
  }
  const reviewed = await preview();
  assert.deepEqual(reviewed.map(row => row.id).sort(), ["a", "b"]);
  f.put(1, true); // Same metadata and review identities; only bytes changed.
  const before = f.snapshot();
  for (const payload of [{ apply: true, expected: reviewed }, { apply: true }]) {
    const refused = await post(payload);
    const reply = await refused.json();
    assert.deepEqual(f.snapshot(), before, "both API apply forms must preserve bytes and log");
    assert.equal(refused.status, 409);
    f.notDisclosed(reply.error);
  }

  f.put(1, false);
  const accepted = await post({ apply: true, expected: await preview() });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).deprecated, 2);
  assert.deepEqual(f.snapshot().notes[2], before.notes[2]);
});
