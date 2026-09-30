"use client";

/**
 * Waitlist admin dashboard.
 *
 * Auth: one secret field, sent both as `Authorization: Bearer` and as
 * `x-admin-password`, so either WAITLIST_STATS_TOKEN or ADMIN_PASSWORD works.
 * Data: /api/waitlist/stats + /api/waitlist/export?format=json.
 * Internal tool: English only, no i18n, mirrors /admin conventions.
 *
 * Presentation is Styx with `chrome={false}` on an ink ground (2026-09-30, the
 * redesign on the front end Spizz made for Styx; the look is ../admin.css):
 * this page supplies its own frame. It must not render the public header or
 * footer: the footer is what links here, and StyxFooter pulls in i18n this
 * English-only tool has no business loading. Discreet on purpose: no scene, no
 * veil, no gleam, no reveal, and `noindex` in ./layout.tsx.
 *
 * Careful when editing: below the login gate, `const t = stats?.totals`. That
 * `t` is the totals object, NOT the i18n translate function.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Lock,
  RefreshCw,
  Download,
  LogOut,
  Users,
  MailCheck,
  Hourglass,
  Percent,
  TrendingUp,
  AlertTriangle,
} from "lucide-react";
import StyxShell from "../../_styx/StyxShell";
import "../admin.css";

// Chart series: two hues only, both from the Styx palette. The ground's own
// foreground (paper on this ink page) carries the larger series, the cyan seal
// carries the subset that sits inside it. Both are legible and
// CVD-distinguishable on the panel, and the legend repeats the identity in
// words so it is never colour-alone.
const CHART_SIGNUPS = "var(--styx-fg)";
const CHART_CONFIRMED = "var(--styx-accent)";

interface WaitlistRecordRow {
  email: string;
  status: "pending" | "confirmed";
  interest: "mobile" | "extension" | "sdk" | null;
  locale: string;
  source: string | null;
  country: string | null;
  createdAt: string;
  confirmedAt: string | null;
}

interface DailyPoint {
  date: string;
  signups: number;
  confirmed: number;
}

interface StatsPayload {
  generatedAt: string;
  config: { kv: boolean; resend: boolean; emailFrom: string | null; siteUrl: string };
  totals: {
    signups: number;
    confirmed: number;
    pending: number;
    unsubscribed: number;
    mailFailures: number;
  };
  rates: { confirmationRate: number };
  last7d: { signups: number; confirmed: number };
  last30d: { signups: number; confirmed: number };
  daily: DailyPoint[];
  breakdown: {
    interest: Record<string, number>;
    locale: Record<string, number>;
    source: Record<string, number>;
    country: Record<string, number>;
  };
}

// FROZEN LITERAL. Renaming this silently logs the founder out and orphans the
// saved credential. The rebrand is visible copy only.
const STORAGE_KEY = "p01-wl-admin-key";

/**
 * THE KEY LIVES FOR THE TAB, NOT FOR THE DISK.
 *
 * This key unlocks /api/waitlist/export: every subscriber's email, country,
 * locale, interest and dates. Held in `localStorage` it outlived the tab, the
 * session and the reboot, on the SAME ORIGIN as the pay app, so a storage or
 * device dump of the operator's browser taken any time later, or any script
 * that can read this origin, found a live credential rather than the trace of
 * a page somebody once opened.
 *
 * `sessionStorage` is still same-origin: this shortens the credential's LIFE,
 * it does not isolate it. What it buys is that the window in which a dump is
 * worth anything is the window in which the operator is working.
 *
 * `readKey`/`rememberKey`/`forgetKey` are also where a browser with storage
 * switched off stops being a crash: every access is guarded, and the page then
 * simply asks for the key each time.
 *
 * Pinned by `__tests__/pages/WaitlistAdminKeyStorage.test.tsx`.
 */
function readKey(): string | null {
  try {
    // A key an older build persisted is dropped on sight, and never reused: it
    // may already be in somebody's dump, and reconnecting with it would keep it
    // alive across the very reboot this stops it surviving.
    if (localStorage.getItem(STORAGE_KEY) !== null) localStorage.removeItem(STORAGE_KEY);
  } catch {
    // No storage: nothing to clean up.
  }
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function rememberKey(key: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, key);
  } catch {
    // Storage refused (private mode, quota, a blocked origin). The page works
    // without it; the operator retypes the key after a reload.
  }
}

function forgetKey(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to forget.
  }
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to forget.
  }
}

type InterestFilter = "all" | "mobile" | "extension" | "sdk" | "none";
type StatusFilter = "all" | "pending" | "confirmed";

const INTEREST_LABELS: Record<string, string> = {
  mobile: "Mobile app",
  extension: "Extension",
  sdk: "SDK",
};

function authHeaders(secret: string): HeadersInit {
  return { Authorization: `Bearer ${secret}`, "x-admin-password": secret };
}

/**
 * Flag image for an ISO alpha-2 code. Emoji flags do not render on Windows,
 * so this uses flagcdn's tiny PNGs (admin-only page, external fetch is fine).
 * A plain <img>: a 20 px flag needs no loader. (The disable comment that sat
 * here named a rule this ESLint config does not load, which is itself a lint
 * error, so it went.)
 */
function Flag({ cc }: { cc: string }) {
  return (
    <img
      src={`https://flagcdn.com/w20/${cc.toLowerCase()}.png`}
      alt={cc}
      title={cc}
      width={20}
      height={14}
      style={{
        display: "inline-block",
        border: "1px solid var(--styx-rule)",
        verticalAlign: "-2px",
      }}
    />
  );
}

function fmtDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A row of the veil's cells under the gate's head: still, decorative. */
const GATE_CELLS = [true, false, true, true, false, false, false, true, false, false];

// ── KPI tile ─────────────────────────────────────────────────────────────

function Tile({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Users;
  label: string;
  value: string | number;
}) {
  return (
    <div className="styx-card">
      <p className="styx-card-label">
        <Icon size={12} style={{ color: "var(--styx-faint)" }} aria-hidden />
        {label}
      </p>
      <p className="styx-admin-figure">{value}</p>
    </div>
  );
}

// ── Daily bar chart (30d, grouped: signups + confirmed) ──────────────────

function DailyChart({ daily }: { daily: DailyPoint[] }) {
  const [hover, setHover] = useState<{ i: number; px: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const W = 900;
  const H = 200;
  const PAD_L = 34;
  const PAD_R = 8;
  const PAD_T = 10;
  const PAD_B = 24;
  const innerW = W - PAD_L - PAD_R;
  const innerH = H - PAD_T - PAD_B;

  const maxY = Math.max(1, ...daily.map((d) => d.signups));
  const slot = innerW / daily.length;
  const barW = Math.max(2, (slot - 5) / 2); // 2px gap inside the pair, 3px or more between groups

  const y = (v: number) => PAD_T + innerH - (v / maxY) * innerH;
  const gridSteps = [0.25, 0.5, 0.75, 1];

  return (
    <div className="styx-panel" style={{ position: "relative" }} ref={wrapRef}>
      <div
        className="styx-panel-head"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "0.75rem",
        }}
      >
        <p className="styx-overline">Signups per day &middot; last 30 days</p>
        {/* legend: 2 series, colour + text token (identity never colour-alone) */}
        <div style={{ display: "flex", alignItems: "center", gap: "1.25rem" }}>
          <span
            className="styx-mono"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "0.45rem",
              fontSize: "0.6875rem",
            }}
          >
            <span
              style={{ width: "9px", height: "9px", background: CHART_SIGNUPS }}
              aria-hidden
            />
            Signups
          </span>
          <span
            className="styx-mono"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "0.45rem",
              fontSize: "0.6875rem",
            }}
          >
            <span
              style={{ width: "9px", height: "9px", background: CHART_CONFIRMED }}
              aria-hidden
            />
            Confirmed
          </span>
        </div>
      </div>

      <div className="styx-panel-body">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          style={{ width: "100%", height: "auto", display: "block" }}
          role="img"
          aria-label="Daily waitlist signups and confirmations, last 30 days"
          onMouseLeave={() => setHover(null)}
        >
          {/* recessive grid + y labels */}
          {gridSteps.map((s) => (
            <g key={s}>
              <line
                x1={PAD_L}
                x2={W - PAD_R}
                y1={y(maxY * s)}
                y2={y(maxY * s)}
                strokeWidth={1}
                style={{ stroke: "var(--styx-rule-soft)" }}
              />
              <text
                x={PAD_L - 6}
                y={y(maxY * s) + 3}
                textAnchor="end"
                fontSize={9}
                style={{ fill: "var(--styx-faint)", fontFamily: "var(--styx-mono)" }}
              >
                {Math.round(maxY * s)}
              </text>
            </g>
          ))}
          <line
            x1={PAD_L}
            x2={W - PAD_R}
            y1={PAD_T + innerH}
            y2={PAD_T + innerH}
            strokeWidth={1}
            style={{ stroke: "var(--styx-rule)" }}
          />

          {daily.map((d, i) => {
            const gx = PAD_L + i * slot;
            const active = hover?.i === i;
            return (
              <g
                key={d.date}
                onMouseEnter={() => setHover({ i, px: ((gx + slot / 2) / W) * 100 })}
              >
                {/* hit target bigger than the marks */}
                <rect
                  x={gx}
                  y={PAD_T}
                  width={slot}
                  height={innerH}
                  style={{ fill: active ? "var(--styx-rule-soft)" : "transparent" }}
                />
                <rect
                  x={gx + (slot - (barW * 2 + 2)) / 2}
                  y={y(d.signups)}
                  width={barW}
                  height={Math.max(d.signups > 0 ? 1.5 : 0, PAD_T + innerH - y(d.signups))}
                  style={{ fill: CHART_SIGNUPS }}
                />
                <rect
                  x={gx + (slot - (barW * 2 + 2)) / 2 + barW + 2}
                  y={y(d.confirmed)}
                  width={barW}
                  height={Math.max(d.confirmed > 0 ? 1.5 : 0, PAD_T + innerH - y(d.confirmed))}
                  style={{ fill: CHART_CONFIRMED }}
                />
                {/* sparse x labels: every 7th day, and the last one unless it
                    would sit on top of the 7th-day label just before it */}
                {(i % 7 === 0 || (i === daily.length - 1 && i % 7 > 2)) && (
                  <text
                    x={gx + slot / 2}
                    y={H - 8}
                    textAnchor="middle"
                    fontSize={9}
                    style={{ fill: "var(--styx-faint)", fontFamily: "var(--styx-mono)" }}
                  >
                    {d.date.slice(5)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {hover && daily[hover.i] && (
        <div
          className="styx-panel styx-mono"
          style={{
            position: "absolute",
            left: `clamp(4px, ${hover.px}%, calc(100% - 140px))`,
            bottom: "3.2rem",
            zIndex: 10,
            pointerEvents: "none",
            whiteSpace: "nowrap",
            padding: "0.5rem 0.8rem",
            background: "var(--styx-panel-2)",
            fontSize: "0.6875rem",
            lineHeight: 1.6,
          }}
        >
          <div style={{ color: "var(--styx-faint)", marginBottom: "0.15rem" }}>
            {daily[hover.i].date}
          </div>
          <div style={{ color: "var(--styx-fg)" }}>
            <span style={{ color: CHART_SIGNUPS }}>■</span> signups{" "}
            {daily[hover.i].signups}
          </div>
          <div style={{ color: "var(--styx-fg)" }}>
            <span style={{ color: CHART_CONFIRMED }}>■</span> confirmed{" "}
            {daily[hover.i].confirmed}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Band heading: the band's number as one of the veil's cells ───────────

function BandHead({
  numeral,
  index,
  title,
}: {
  numeral: string;
  index: string;
  title: string;
}) {
  return (
    <div className="styx-admin-head">
      <span className="styx-admin-cell" aria-hidden="true">
        {numeral}
      </span>
      <div>
        <p className="styx-index">{index}</p>
        <h2 className="styx-admin-h2">{title}</h2>
      </div>
    </div>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────

export default function WaitlistAdminPage() {
  const [secret, setSecret] = useState("");
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [stats, setStats] = useState<StatsPayload | null>(null);
  const [records, setRecords] = useState<WaitlistRecordRow[]>([]);

  const [interestFilter, setInterestFilter] = useState<InterestFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");
  const [sortAsc, setSortAsc] = useState(false);

  const fetchAll = useCallback(async (key: string) => {
    setLoading(true);
    setError("");
    try {
      const [statsRes, recordsRes] = await Promise.all([
        fetch("/api/waitlist/stats", { headers: authHeaders(key) }),
        fetch("/api/waitlist/export?format=json", { headers: authHeaders(key) }),
      ]);
      if (statsRes.status === 401 || recordsRes.status === 401) {
        setConnected(false);
        forgetKey();
        setError("Invalid key");
        return;
      }
      if (!statsRes.ok || !recordsRes.ok) {
        // Covers a real outage AND the API's 503 "not_configured", which is a
        // missing server secret rather than an outage. One branch, honest words.
        setError(
          "No answer from the stats API: it may be unreachable, or the server may have no stats token or admin password set.",
        );
        return;
      }
      const s = (await statsRes.json()) as StatsPayload;
      const r = (await recordsRes.json()) as { records: WaitlistRecordRow[] };
      setStats(s);
      setRecords(r.records);
      setConnected(true);
      rememberKey(key);
    } catch {
      setError("Network error");
    } finally {
      setLoading(false);
    }
  }, []);

  // Auto-reconnect with a stored key
  useEffect(() => {
    const saved = readKey();
    if (saved) {
      setSecret(saved);
      fetchAll(saved);
    }
  }, [fetchAll]);

  const downloadCsv = useCallback(async () => {
    const res = await fetch("/api/waitlist/export", { headers: authHeaders(secret) });
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `waitlist-export-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }, [secret]);

  const disconnect = useCallback(() => {
    forgetKey();
    setConnected(false);
    setSecret("");
    setStats(null);
    setRecords([]);
  }, []);

  const interestCounts = useMemo(() => {
    const c: Record<InterestFilter, number> = { all: records.length, mobile: 0, extension: 0, sdk: 0, none: 0 };
    for (const r of records) {
      if (r.interest === "mobile") c.mobile++;
      else if (r.interest === "extension") c.extension++;
      else if (r.interest === "sdk") c.sdk++;
      else c.none++;
    }
    return c;
  }, [records]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rows = records.filter((r) => {
      if (interestFilter === "none" && r.interest !== null) return false;
      if (interestFilter !== "all" && interestFilter !== "none" && r.interest !== interestFilter) return false;
      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (
        q &&
        !r.email.includes(q) &&
        !(r.source ?? "").includes(q) &&
        !(r.country ?? "").toLowerCase().includes(q)
      )
        return false;
      return true;
    });
    rows.sort((a, b) =>
      sortAsc
        ? a.createdAt.localeCompare(b.createdAt)
        : b.createdAt.localeCompare(a.createdAt),
    );
    return rows;
  }, [records, interestFilter, statusFilter, search, sortAsc]);

  // ── Login gate ──────────────────────────────────────────────────────────
  if (!connected) {
    return (
      <StyxShell chrome={false} ground="ink">
        <div className="styx-admin-gate">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (secret.trim()) fetchAll(secret.trim());
            }}
            className="styx-panel styx-admin-gate-panel"
          >
            <div className="styx-panel-head">
              <p className="styx-overline">Styx Protocol &middot; Admin</p>
              <h1 className="styx-admin-gate-title">
                <Lock size={16} style={{ color: "var(--styx-faint)" }} aria-hidden />
                Waitlist admin
              </h1>
              <div className="styx-admin-gate-cells" aria-hidden="true">
                {GATE_CELLS.map((on, i) => (
                  <span key={i} data-on={on ? "true" : undefined} />
                ))}
              </div>
            </div>
            <div className="styx-panel-body styx-stack">
              <div className="styx-field">
                <label className="styx-label" htmlFor="wl-admin-key">
                  Stats token or admin password
                </label>
                <input
                  id="wl-admin-key"
                  type="password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  autoComplete="current-password"
                  className="styx-input styx-input-mono"
                />
              </div>
              {error && <p className="styx-form-error">{error}</p>}
              <button
                type="submit"
                disabled={loading || !secret.trim()}
                className="styx-btn"
              >
                {loading ? "Connecting" : "Connect"}
              </button>
            </div>
          </form>
        </div>
      </StyxShell>
    );
  }

  const t = stats?.totals;
  const rate = stats ? Math.round(stats.rates.confirmationRate * 1000) / 10 : 0;

  // ── Dashboard ───────────────────────────────────────────────────────────
  return (
    <StyxShell chrome={false} ground="ink">
      <div className="styx-container styx-admin">
        {/* The page's own bar. */}
        <div className="styx-admin-bar">
          <div>
            <p className="styx-overline">Styx Protocol &middot; Admin</p>
            <h1 className="styx-admin-title">Waitlist</h1>
          </div>
          <div className="styx-admin-actions">
            <button
              type="button"
              onClick={() => fetchAll(secret)}
              className="styx-btn-ghost"
              title="Refresh"
            >
              <RefreshCw size={12} className={loading ? "animate-spin" : ""} aria-hidden />
              Refresh
            </button>
            <button
              type="button"
              onClick={downloadCsv}
              className="styx-btn"
              title="Download CSV"
            >
              <Download size={12} aria-hidden />
              CSV
            </button>
            <button
              type="button"
              onClick={disconnect}
              className="styx-btn-ghost"
              title="Disconnect"
            >
              <LogOut size={12} aria-hidden />
              Exit
            </button>
          </div>
        </div>

        {/* config warnings */}
        {stats && (!stats.config.kv || !stats.config.resend || (t && t.mailFailures > 0)) && (
          <div className="styx-admission" style={{ marginTop: "1.75rem" }}>
            <p className="styx-admission-title">
              <AlertTriangle
                size={12}
                aria-hidden
                style={{ verticalAlign: "-2px", marginRight: "0.45rem" }}
              />
              Configuration
            </p>
            <p
              className="styx-admission-body"
              style={{ display: "flex", flexWrap: "wrap", gap: "0.35rem 1rem" }}
            >
              {!stats.config.kv && <span>KV not configured.</span>}
              {!stats.config.resend && <span>Resend not configured.</span>}
              {t && t.mailFailures > 0 && <span>{t.mailFailures} mail send failure(s).</span>}
            </p>
          </div>
        )}

        {/* totals + chart */}
        <section className="styx-admin-band">
          <BandHead numeral="01" index="Totals" title="Signups and confirmations." />

          <div className="styx-grid styx-grid-3 styx-admin-tiles">
            <Tile icon={Users} label="Signups" value={t?.signups ?? 0} />
            <Tile icon={MailCheck} label="Confirmed" value={t?.confirmed ?? 0} />
            <Tile icon={Hourglass} label="Pending" value={t?.pending ?? 0} />
            <Tile icon={Percent} label="Confirmation rate" value={`${rate}%`} />
            <Tile icon={TrendingUp} label="Last 7 days" value={stats?.last7d.signups ?? 0} />
            <Tile icon={Users} label="Unsubscribed" value={t?.unsubscribed ?? 0} />
          </div>

          {/* chart */}
          {stats && (
            <div style={{ marginTop: "1.5rem" }}>
              <DailyChart daily={stats.daily} />
            </div>
          )}
        </section>

        {/* entries */}
        <section className="styx-admin-band">
          <BandHead numeral="02" index="Entries" title="Every row the export returns." />

          {/* filters */}
          <div className="styx-admin-filters">
            {(
              [
                ["all", `All ${interestCounts.all}`],
                ["mobile", `Mobile ${interestCounts.mobile}`],
                ["extension", `Extension ${interestCounts.extension}`],
                ["sdk", `SDK ${interestCounts.sdk}`],
                ["none", `No pick ${interestCounts.none}`],
              ] as [InterestFilter, string][]
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className="styx-chip styx-admin-filter"
                aria-pressed={interestFilter === k}
                onClick={() => setInterestFilter(k)}
              >
                {label}
              </button>
            ))}
            <span aria-hidden className="styx-admin-divider" />
            {(
              [
                ["all", "Any status"],
                ["pending", "Pending"],
                ["confirmed", "Confirmed"],
              ] as [StatusFilter, string][]
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className="styx-chip styx-admin-filter"
                aria-pressed={statusFilter === k}
                onClick={() => setStatusFilter(k)}
              >
                {label}
              </button>
            ))}
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search email, source or country"
              aria-label="Search email, source or country"
              className="styx-input styx-input-mono styx-admin-search"
            />
          </div>

          {/* table */}
          <div className="styx-table-wrap">
            <table className="styx-table" style={{ minWidth: "800px" }}>
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Status</th>
                  <th>Interest</th>
                  <th>Locale</th>
                  <th>Country</th>
                  <th>Source</th>
                  <th
                    onClick={() => setSortAsc((v) => !v)}
                    title="Toggle sort"
                    aria-sort={sortAsc ? "ascending" : "descending"}
                    style={{ cursor: "pointer", userSelect: "none" }}
                  >
                    Signed up {sortAsc ? "(oldest)" : "(newest)"}
                  </th>
                  <th>Confirmed at</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => (
                  <tr key={r.email}>
                    <td className="styx-mono styx-admin-strong">{r.email}</td>
                    <td>
                      {r.status === "confirmed" ? (
                        <span className="styx-chip">
                          <span className="styx-dot" aria-hidden />
                          confirmed
                        </span>
                      ) : (
                        <span className="styx-chip">pending</span>
                      )}
                    </td>
                    <td>
                      {r.interest ? (
                        INTEREST_LABELS[r.interest]
                      ) : (
                        <span style={{ color: "var(--styx-faint)" }}>–</span>
                      )}
                    </td>
                    <td className="styx-mono" style={{ textTransform: "uppercase" }}>
                      {r.locale}
                    </td>
                    <td className="styx-mono">
                      {r.country ? (
                        <Flag cc={r.country} />
                      ) : (
                        <span style={{ color: "var(--styx-faint)" }}>–</span>
                      )}
                    </td>
                    <td className="styx-mono">{r.source ?? ""}</td>
                    <td className="styx-mono" style={{ whiteSpace: "nowrap" }}>
                      {fmtDate(r.createdAt)}
                    </td>
                    <td className="styx-mono" style={{ whiteSpace: "nowrap" }}>
                      {fmtDate(r.confirmedAt)}
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td
                      colSpan={8}
                      className="styx-note styx-center"
                      style={{ paddingBlock: "2.75rem" }}
                    >
                      No entries match the current filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <p className="styx-note styx-mono" style={{ marginTop: "1.25rem" }}>
            {stats ? `Generated ${fmtDate(stats.generatedAt)} · ${filtered.length}/${records.length} rows shown` : ""}
          </p>
        </section>

        <div className="styx-footer-legal">
          <span>Styx Protocol &middot; internal tool, not a public page</span>
          <span>The key lives in this tab only, and is forgotten on Exit.</span>
        </div>
      </div>
    </StyxShell>
  );
}
