/**
 * Memories: filterable/sortable table over GET /api/memories. Each row shows
 * title, tier chip, type, strength, importance, and the signature retention
 * bar. Clicking a row opens the shared detail drawer.
 */
import { useCallback, useEffect, useRef, useState } from "react";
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

const PAGE_SIZE = 500;
const STATUSES: MemoryStatus[] = ["active", "consolidated", "deprecated", "disputed"];
const SORTS: MemoryQuery["sort"][] = ["retention", "strength", "importance", "title"];

export function Memories() {
  const [rows, setRows] = useState<MemoryListItem[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [offset, setOffset] = useState(0);
  const [pageOffset, setPageOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [openRow, setOpenRow] = useState<Pick<MemoryListItem, "id" | "path"> | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const closeMemory = useCallback(() => {
    setOpenRow(null);
    // Pagination, filtering or reinforcement can remove the initiating row.
    (opener.current?.isConnected ? opener.current : heading.current)?.focus();
    opener.current = null;
  }, []);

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
      .memoryPage({ tier, type, status, sort, q, limit: PAGE_SIZE, offset }, signal)
      .then((page) => {
        if (signal.aborted) return;
        setRows(page.rows);
        setTypes(page.types);
        setPageOffset(page.offset);
        setTotal(page.total);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [tier, type, status, sort, q, offset, refresh]);

  // Keep a selected type visible even if an external edit removes its last note.
  const typeOptions = type && !types.includes(type) ? [...types, type].sort() : types;
  const changeFilter = (action: () => void) => {
    setOffset(0);
    action();
  };
  const range = total === 0 ? "0 matches"
    : `${pageOffset + 1}–${pageOffset + rows.length} of ${total} ${total === 1 ? "match" : "matches"}`;
  const canStep = !loading && error === null;
  const canGoBack = canStep && pageOffset > 0;
  const canGoNext = canStep && pageOffset + rows.length < total;

  return (
    <div className="view memories-view">
      <div className="view-head">
        <h1 tabIndex={-1} ref={heading}>Memories</h1>
        <span className="sub" role="status">{!loading && !error && range}</span>
      </div>

      <div className="filters">
        <Select label="Tier" value={tier} onChange={(v) => changeFilter(() => setTier(v as Tier | ""))}>
          <option value="">all</option>
          {TIERS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </Select>

        <Select label="Type" value={type} onChange={(v) => changeFilter(() => setType(v))}>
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
          onChange={(v) => changeFilter(() => setStatus(v as MemoryStatus | ""))}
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
          onChange={(v) => changeFilter(() => setSort(v as NonNullable<MemoryQuery["sort"]>))}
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
          onChange={(e) => changeFilter(() => setQ(e.target.value))}
        />
      </div>

      {error && <div className="banner-err">{error}</div>}

      <nav className="filters" aria-label="Memory pages">
        {/* Keep keyboard focus while a request loads or reaches an endpoint. */}
        <button type="button" className="btn btn-ghost" aria-disabled={!canGoBack}
          onClick={() => { if (canGoBack) setOffset(Math.max(0, pageOffset - PAGE_SIZE)); }}>Previous page</button>
        <button type="button" className="btn btn-ghost" aria-disabled={!canGoNext}
          onClick={() => { if (canGoNext) setOffset(pageOffset + PAGE_SIZE); }}>Next page</button>
      </nav>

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
            <div className="mrow" key={m.path}
              onClick={(e) => e.currentTarget.querySelector<HTMLButtonElement>(".memory-title")?.click()}>
              <div className="mcell-title">
                <button type="button" className="t memory-title" aria-haspopup="dialog"
                  onClick={(e) => {
                    e.stopPropagation();
                    opener.current = e.currentTarget;
                    setOpenRow({ id: m.id, path: m.path });
                  }}>{m.title}</button>
                {m.summary && <div className="sum">{m.summary}</div>}
                <div className="bar-wrap">
                  <RetentionBar retention={m.retention} />
                </div>
              </div>
              <div className="mcell-tier">
                <TierChip tier={m.tier} />
              </div>
              <div className="mcell-type">
                <span className="muted mono">
                  {m.type}
                </span>
                <StatusPill status={m.status} />
              </div>
              <div className="num mcell-strength"><span className="mrow-label">Strength </span><span>×{m.strength}</span></div>
              <div className="num mcell-importance"><span className="mrow-label">Importance </span><span>{m.importance}</span></div>
            </div>
          ))
        )}
      </div>

      {openRow && (
        <MemoryDrawer key={JSON.stringify([openRow.id, openRow.path])} id={openRow.id} path={openRow.path} onClose={closeMemory}
          focusCloseOnOpen onReinforced={() => setRefresh((n) => n + 1)} />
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
