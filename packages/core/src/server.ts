/**
 * Local control-panel API. A `node:http` server bound to
 * loopback that exposes the engine as JSON and (optionally) serves the built
 * panel SPA. No auth by design — it listens on 127.0.0.1 only.
 */

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { z } from "zod";
import { AmbiguousConsolidationError, runConsolidation, StaleConsolidationPreviewError } from "./consolidate.js";
import { decayReport, InvalidDecaySourceError, retentionFor, runDecay, StaleDecayPreviewError } from "./decay.js";
import { buildGraph } from "./graph.js";
import { recall } from "./recall.js";
import { buildIndex, search } from "./search.js";
import { vaultStats } from "./stats.js";
import { refreshStore } from "./store.js";
import { AmbiguousReinforceError, InvalidReinforcementSourceError, getMemory, listMemories, readRuns, reinforce } from "./vault.js";
import type { Tier, Vault } from "./types.js";
import { TIERS } from "./types.js";

const decayRequest = z.object({
  apply: z.boolean().optional(),
  expected: z.array(z.object({
    id: z.string(), path: z.string(), title: z.string(), tier: z.enum(TIERS),
  })).optional(),
});

const consolidationRequest = z.object({
  apply: z.boolean().optional(),
  review: z.boolean().optional(),
  expectedReview: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

interface ServerOptions {
  /** Directory of the built panel SPA. When set, non-API GETs serve it. */
  staticDir?: string;
}

export function createServer(vault: Vault, options: ServerOptions = {}) {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";

    try {
      if (path.startsWith("/api/")) {
        // Decay reads its request first, then refreshes immediately before planning.
        if (method !== "POST" || (path !== "/api/ops/decay" && path !== "/api/ops/consolidate")) {
          refreshStore(vault.root);
        }
        await handleApi(vault, req, res, method, path, url);
        return;
      }
      if (method === "GET" && options.staticDir) {
        serveStatic(options.staticDir, path, res);
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = err instanceof AmbiguousReinforceError || err instanceof InvalidReinforcementSourceError ||
        err instanceof AmbiguousConsolidationError || err instanceof InvalidDecaySourceError || err instanceof StaleDecayPreviewError ||
        err instanceof StaleConsolidationPreviewError ? 409 : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

async function handleApi(
  vault: Vault,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  url: URL,
): Promise<void> {
  // GET /api/stats
  if (method === "GET" && path === "/api/stats") {
    return sendJson(res, 200, vaultStats(vault));
  }

  // GET /api/memories
  if (method === "GET" && path === "/api/memories") {
    const tier = url.searchParams.get("tier") as Tier | null;
    const type = url.searchParams.get("type");
    const status = url.searchParams.get("status");
    const q = url.searchParams.get("q")?.toLowerCase();
    const sort = url.searchParams.get("sort") ?? "retention";
    const include = url.searchParams.get("include");
    const limitParam = url.searchParams.get("limit") ?? "500";
    const offsetParam = url.searchParams.get("offset") ?? "0";
    const limit = Number(limitParam);
    const offset = Number(offsetParam);
    if (include === "page" && (
      !/^[1-9]\d*$/.test(limitParam) || limit > 500 ||
      !/^\d+$/.test(offsetParam) || !Number.isSafeInteger(offset)
    )) return sendJson(res, 400, { error: "Use a page limit of 1 through 500 and a non-negative safe integer offset." });
    const now = include === "page" ? new Date() : undefined;
    const memories = listMemories(vault);
    let rows = memories.map((m) => ({
      id: m.frontmatter.id,
      title: m.frontmatter.title,
      tier: m.frontmatter.tier,
      type: m.frontmatter.type,
      status: m.frontmatter.status,
      importance: m.frontmatter.importance,
      strength: m.frontmatter.strength,
      summary: m.frontmatter.summary,
      path: m.path,
      retention: retentionFor(m.frontmatter, vault.config.decay, now),
    }));
    if (tier) rows = rows.filter((r) => r.tier === tier);
    if (type) rows = rows.filter((r) => r.type === type);
    if (status) rows = rows.filter((r) => r.status === status);
    if (q) rows = rows.filter((r) => `${r.title} ${r.summary}`.toLowerCase().includes(q));
    rows.sort((a, b) => {
      const order = sort === "strength" ? b.strength - a.strength
        : sort === "importance" ? b.importance - a.importance
        : sort === "title" ? a.title.localeCompare(b.title)
        : a.retention - b.retention; // default: most-decayed first
      if (order || include !== "page") return order;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    if (include === "page") {
      const total = rows.length;
      // The vault is live; edits can remove the original page between requests.
      const start = offset < total ? offset : Math.floor(Math.max(0, total - 1) / limit) * limit;
      const types = [...new Set(memories.map((m) => m.frontmatter.type))].sort();
      return sendJson(res, 200, { rows: rows.slice(start, start + limit), types, total, offset: start });
    }
    const page = rows.slice(0, limit);
    if (include === "types") {
      // Type choices describe the vault, not just the filtered/capped page.
      const types = [...new Set(memories.map((m) => m.frontmatter.type))].sort();
      return sendJson(res, 200, { rows: page, types });
    }
    return sendJson(res, 200, page);
  }

  // GET /api/memories/:id
  const memMatch = path.match(/^\/api\/memories\/([^/]+)$/);
  if (method === "GET" && memMatch) {
    const id = decodeURIComponent(memMatch[1] ?? "");
    const expectedPath = url.searchParams.get("path");
    const all = listMemories(vault);
    // A clicked row names a specific indexed path and the ID observed there.
    // Never interpret the supplied path as a filesystem lookup.
    const memory = expectedPath === null ? getMemory(vault, id) :
      all.find((m) => m.path === expectedPath && m.frontmatter.id === id);
    if (!memory) return expectedPath === null
      ? sendJson(res, 404, { error: "memory not found" })
      : sendJson(res, 409, { error: "This row no longer matches the vault. Refresh Memories and try again." });
    const ambiguousId = all.filter((m) => m.frontmatter.id === memory.frontmatter.id).length > 1;
    if (ambiguousId && expectedPath === null) {
      return sendJson(res, 409, { error: "Duplicate memory ID. Open a specific row in Memories or run engram doctor." });
    }
    const resolveLink = (to: string) => all.find((m) => m.frontmatter.id === to || m.path === to);
    return sendJson(res, 200, {
      ...memory.frontmatter,
      body: memory.body,
      path: memory.path,
      ...(ambiguousId ? { ambiguousId: true } : {}),
      retention: retentionFor(memory.frontmatter, vault.config.decay),
      links: memory.frontmatter.links.map((l) => ({
        ...l,
        title: resolveLink(l.to)?.frontmatter.title ?? l.to,
      })),
    });
  }

  // POST /api/memories/:id/reinforce
  const reinforceMatch = path.match(/^\/api\/memories\/([^/]+)\/reinforce$/);
  if (method === "POST" && reinforceMatch) {
    const id = decodeURIComponent(reinforceMatch[1] ?? "");
    const expectedPath = url.searchParams.get("path");
    if (expectedPath !== null) {
      const current = getMemory(vault, id);
      if (current?.frontmatter.id !== id || current.path !== expectedPath) {
        return sendJson(res, 409, { error: "This row no longer matches the vault. Refresh Memories and try again." });
      }
    }
    const [updated] = reinforce(vault, [id], "panel");
    if (!updated) return sendJson(res, 404, { error: "memory not found" });
    return sendJson(res, 200, { ...updated.frontmatter, retention: retentionFor(updated.frontmatter, vault.config.decay) });
  }

  // GET /api/search
  if (method === "GET" && path === "/api/search") {
    const q = url.searchParams.get("q") ?? "";
    const tier = (url.searchParams.get("tier") as Tier | null) ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? "10");
    return sendJson(res, 200, search(vault, q, { tier, limit }));
  }

  // GET /api/recall
  if (method === "GET" && path === "/api/recall") {
    const q = url.searchParams.get("q") ?? "";
    const limit = Number(url.searchParams.get("limit") ?? "10");
    return sendJson(res, 200, recall(vault, q, { limit }));
  }

  // GET /api/graph
  if (method === "GET" && path === "/api/graph") {
    return sendJson(res, 200, buildGraph(vault));
  }

  // GET /api/decay
  if (method === "GET" && path === "/api/decay") {
    return sendJson(res, 200, decayReport(vault));
  }

  // GET /api/runs
  if (method === "GET" && path === "/api/runs") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    return sendJson(res, 200, readRuns(vault, limit));
  }

  // POST /api/ops/*
  if (method === "POST" && path === "/api/ops/decay") {
    const body = decayRequest.safeParse(await readBody(req));
    if (!body.success || (body.data.expected !== undefined && body.data.apply !== true)) {
      return sendJson(res, 400, { error: "Invalid decay request. Provide reviewed candidates only when applying." });
    }
    refreshStore(vault.root);
    return sendJson(res, 200, runDecay(vault, body.data));
  }
  if (method === "POST" && path === "/api/ops/consolidate") {
    const body = consolidationRequest.safeParse(await readBody(req));
    if (!body.success || (body.data.expectedReview !== undefined && body.data.apply !== true)) {
      return sendJson(res, 400, { error: "Invalid consolidation request. Preview again before applying." });
    }
    refreshStore(vault.root);
    return sendJson(res, 200, runConsolidation(vault, body.data));
  }
  if (method === "POST" && path === "/api/ops/reindex") {
    const index = buildIndex(vault, true);
    return sendJson(res, 200, { indexed: Object.keys(index.docs).length });
  }

  sendJson(res, 404, { error: `no route for ${method} ${path}` });
}

function serveStatic(staticDir: string, urlPath: string, res: ServerResponse): void {
  const rel = urlPath === "/" ? "index.html" : normalize(urlPath).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
  let file = join(staticDir, rel);
  if (!existsSync(file) || !statSync(file).isFile()) {
    file = join(staticDir, "index.html"); // SPA fallback
  }
  if (!existsSync(file)) {
    sendJson(res, 404, { error: "panel build not found" });
    return;
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}
