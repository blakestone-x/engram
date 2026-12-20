/**
 * Memories: filterable/sortable table over GET /api/memories. Each row shows
 * title, tier chip, type, strength, importance, and the signature retention
 * bar. Clicking a row opens the shared detail drawer.
 */
import { useEffect, useState } from "react";
import {
  api,
  type MemoryListItem,
  type MemoryQuery,
  type MemoryStatus,
  type Tier,
  TIERS,
} from "../api";
import { RetentionBar, StatusPill, TierChip } from "../components/primitives";
import { MemoryDrawer } from "../components/MemoryDrawer";

const STATUSES: MemoryStatus[] = ["active", "consolidated", "deprecated", "disputed"];
const SORTS: MemoryQuery["sort"][] = ["retention", "strength", "importance", "title"];

export function Memories() {
  const [rows, setRows] = useState<MemoryListItem[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [openRow, setOpenRow] = useState<Pick<MemoryListItem, "id" | "path"> | null>(null);

  const [tier, setTier] = useState<Tier | "">("");
  const [type, setType] = useState<string>("");
  const [status, setStatus] = useState<MemoryStatus | "">("");
  const [sort, setSort] = useState<NonNullable<MemoryQuery["sort"]>>("retention");
  const [q, setQ] = useState("");

  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    setLoading(true);
    setError(null);
    api
      .memoryPage({ tier, type, status, sort, q, limit: 500 }, signal)
      .then((page) => {
        if (signal.aborted) return;
        setRows(page.rows);
        setTypes(page.types);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [tier, type, status, sort, q, refresh]);

  // Keep a selected type visible even if an external edit removes its last note.
  const typeOptions = type && !types.includes(type) ? [...types, type].sort() : types;

  return (
    <div className="view">
      <div className="view-head">
        <h1>Memories</h1>
        <span className="sub">{!loading && !error && `${rows.length} shown`}</span>
      </div>

      <div className="filters">
        <Select label="Tier" value={tier} onChange={(v) => setTier(v as Tier | "")}>
          <option value="">all</option>
          {TIERS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </Select>

        <Select label="Type" value={type} onChange={setType}>
          <option value="">all</option>
          {typeOptions.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </Select>

        <Select
          label="Status"
          value={status}
          onChange={(v) => setStatus(v as MemoryStatus | "")}
        >
          <option value="">all</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>

        <Select
          label="Sort"
          value={sort}
          onChange={(v) => setSort(v as NonNullable<MemoryQuery["sort"]>)}
        >
          {SORTS.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>

        <div className="spacer" />
        <input
          placeholder="filter title / summary"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      {error && <div className="banner-err">{error}</div>}

      <div className="mtable">
        <div className="mrow head">
          <div>Memory</div>
          <div>Tier</div>
          <div>Type · Status</div>
          <div style={{ textAlign: "right" }}>Strength</div>
          <div style={{ textAlign: "right" }}>Imp.</div>
        </div>

        {loading ? (
          <div className="empty">Loading…</div>
        ) : error ? null : rows.length === 0 ? (
          <div className="empty">No memories match these filters.</div>
        ) : (
          rows.map((m) => (
            <div className="mrow" key={m.path} onClick={() => setOpenRow({ id: m.id, path: m.path })}>
              <div className="mcell-title">
                <div className="t">{m.title}</div>
                {m.summary && <div className="sum">{m.summary}</div>}
                <div className="bar-wrap">
                  <RetentionBar retention={m.retention} />
                </div>
              </div>
              <div>
                <TierChip tier={m.tier} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span className="muted mono" style={{ fontSize: 11 }}>
                  {m.type}
                </span>
                <StatusPill status={m.status} />
              </div>
              <div className="num">×{m.strength}</div>
              <div className="num">{m.importance}</div>
            </div>
          ))
        )}
      </div>

      {openRow && (
        <MemoryDrawer key={JSON.stringify([openRow.id, openRow.path])} id={openRow.id} path={openRow.path} onClose={() => setOpenRow(null)}
          onReinforced={() => setRefresh((n) => n + 1)} />
      )}
    </div>
  );
}

function Select({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  children: React.ReactNode;
}) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <span className="lbl">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
    </label>
  );
}
