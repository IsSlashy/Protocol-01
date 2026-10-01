"use client";

/**
 * Whitelist admin dashboard, in the Styx voice.
 *
 * Presentation only: every fetch, header, hook and handler below is the same
 * one the Protocol 01 version shipped.
 *
 *  - Auth: one secret field, sent as `x-admin-password` on all four calls. The
 *    server compares it to ADMIN_PASSWORD in app/api/whitelist/route.ts. The
 *    password lives in React state and nowhere else, on purpose.
 *  - Data: GET /api/whitelist?admin=true, POST /api/whitelist (approve, reject),
 *    DELETE /api/whitelist with the wallet in the body.
 *  - Internal tool: English only, no i18n, mirrors /admin/waitlist conventions.
 *    There are no admin keys in i18n/{en,fr} and adding them would mean editing
 *    shared files. The Protocol 01 version had no t() call either, so nothing
 *    was translated away here.
 *
 * Frame (2026-09-30, the redesign on the front end Spizz made for Styx): an
 * ink page, StyxShell ground="ink" with chrome={false}, discreet on purpose. It
 * never had the site nav, and the shared header and footer are public-facing.
 * No scene, no veil, no gleam, no reveal: a tool renders what it has at once.
 * The look lives in ./admin.css; the browser tab title and `noindex` come from
 * app/admin/layout.tsx, since a client component cannot export metadata.
 */

import { useState, useEffect, useCallback } from "react";
import {
  Check,
  X,
  Plus,
  Trash2,
  RefreshCw,
  Lock,
  AlertTriangle,
  Copy,
  ExternalLink,
} from "lucide-react";
import StyxShell from "../_styx/StyxShell";
import "./admin.css";

interface WhitelistEntry {
  wallet: string;
  email?: string;
  projectName?: string;
  approvedAt: string;
  approvedBy: string;
}

interface WhitelistData {
  approved: WhitelistEntry[];
  pending: WhitelistEntry[];
}

/** A row of the veil's cells under the gate's head: still, decorative. */
const GATE_CELLS = [true, true, false, true, false, false, true, false, false, false];

function BandHead({ n, index, title }: { n: string; index: string; title: string }) {
  return (
    <div className="styx-admin-head">
      <span className="styx-admin-cell" aria-hidden="true">
        {n}
      </span>
      <div>
        <p className="styx-index">{index}</p>
        <h2 className="styx-admin-h2">{title}</h2>
      </div>
    </div>
  );
}

export default function AdminPage() {
  const [password, setPassword] = useState("");
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [whitelist, setWhitelist] = useState<WhitelistData>({ approved: [], pending: [] });

  // Form for adding new wallet
  const [newWallet, setNewWallet] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newProject, setNewProject] = useState("");

  const fetchWhitelist = useCallback(async () => {
    if (!password) return;

    setIsLoading(true);
    try {
      const res = await fetch("/api/whitelist?admin=true", {
        headers: { "x-admin-password": password },
      });

      if (res.status === 401) {
        setIsAuthenticated(false);
        setError("Invalid password");
        return;
      }

      const data = await res.json();
      setWhitelist(data);
      setIsAuthenticated(true);
      setError("");
    } catch (err) {
      setError("Failed to fetch whitelist");
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  }, [password]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    await fetchWhitelist();
  };

  const handleApprove = async (wallet: string, email?: string, projectName?: string) => {
    try {
      const res = await fetch("/api/whitelist", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-admin-password": password,
        },
        body: JSON.stringify({ wallet, email, projectName, action: "approve" }),
      });

      if (res.ok) {
        await fetchWhitelist();
      }
    } catch (err) {
      console.error("Failed to approve:", err);
    }
  };

  const handleReject = async (wallet: string) => {
    try {
      const res = await fetch("/api/whitelist", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-admin-password": password,
        },
        body: JSON.stringify({ wallet, action: "reject" }),
      });

      if (res.ok) {
        await fetchWhitelist();
      }
    } catch (err) {
      console.error("Failed to reject:", err);
    }
  };

  const handleRevoke = async (wallet: string) => {
    if (!confirm(`Revoke access for ${wallet.slice(0, 8)}...?`)) return;

    try {
      // The wallet travels in the BODY, never in the URL: the address of a
      // developer being revoked is exactly the line a request log should not
      // hold (SWEEP4 round 1, item 15; `app/api/whitelist/route.ts`).
      const res = await fetch(`/api/whitelist`, {
        method: "DELETE",
        headers: { "x-admin-password": password, "content-type": "application/json" },
        body: JSON.stringify({ wallet }),
      });

      if (res.ok) {
        await fetchWhitelist();
      }
    } catch (err) {
      console.error("Failed to revoke:", err);
    }
  };

  const handleAddManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWallet.trim()) return;

    await handleApprove(newWallet.trim(), newEmail.trim(), newProject.trim());
    setNewWallet("");
    setNewEmail("");
    setNewProject("");
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
  };

  // Auto-refresh every 30 seconds
  useEffect(() => {
    if (!isAuthenticated) return;

    const interval = setInterval(fetchWhitelist, 30000);
    return () => clearInterval(interval);
  }, [isAuthenticated, fetchWhitelist]);

  // ── Locked ──────────────────────────────────────────────────────────────
  if (!isAuthenticated) {
    return (
      <StyxShell chrome={false} ground="ink">
        <div className="styx-admin-gate">
          <div className="styx-admin-gate-panel">
            <form onSubmit={handleLogin} className="styx-panel">
              <div className="styx-panel-head">
                <p
                  className="styx-overline"
                  style={{ display: "flex", alignItems: "center", gap: "0.55rem" }}
                >
                  <Lock size={13} aria-hidden="true" />
                  Styx Protocol &middot; Internal tool
                </p>
                <h1 className="styx-admin-gate-title">The whitelist is locked.</h1>
                <div className="styx-admin-gate-cells" aria-hidden="true">
                  {GATE_CELLS.map((on, i) => (
                    <span key={i} data-on={on ? "true" : undefined} />
                  ))}
                </div>
              </div>

              <div className="styx-panel-body styx-stack">
                <div className="styx-field">
                  <label className="styx-label" htmlFor="admin-password">
                    Admin password
                  </label>
                  <input
                    id="admin-password"
                    className="styx-input styx-input-mono"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter admin password"
                    autoComplete="current-password"
                  />
                </div>

                {error && (
                  <p
                    className="styx-form-error"
                    style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}
                  >
                    <AlertTriangle size={14} aria-hidden="true" />
                    {error}
                  </p>
                )}

                <div className="styx-btn-row">
                  <button type="submit" className="styx-btn" disabled={isLoading || !password}>
                    {isLoading ? "Authenticating..." : "Login"}
                  </button>
                </div>
              </div>
            </form>

            <p className="styx-note styx-admin-gate-note">
              What you type is sent to <code>/api/whitelist</code> as a header and compared
              there against <code>ADMIN_PASSWORD</code>. It is held in this tab only, never
              written to storage or a cookie, so closing the tab ends the session.
            </p>
          </div>
        </div>
      </StyxShell>
    );
  }

  const listed = whitelist.approved.length + whitelist.pending.length;

  // ── Dashboard ───────────────────────────────────────────────────────────
  return (
    <StyxShell chrome={false} ground="ink">
      <div className="styx-container styx-admin">
        {/* The page's own bar. chrome={false} means there is no shared header. */}
        <div className="styx-admin-bar">
          <div>
            <span className="styx-wordmark">
              <span className="styx-wordmark-name">Styx</span>
              <span className="styx-wordmark-suffix">Protocol</span>
            </span>
            <h1 className="styx-admin-title">Whitelist admin</h1>
          </div>

          <div className="styx-admin-actions">
            <span className="styx-chip">Internal tool</span>
            <button
              type="button"
              className="styx-btn-ghost"
              onClick={fetchWhitelist}
              disabled={isLoading}
            >
              <RefreshCw size={14} className={isLoading ? "animate-spin" : ""} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>

        <p className="styx-note" style={{ marginTop: "1rem" }}>
          Reloads itself every 30 seconds while this tab is open, and re-sends the password
          each time.
        </p>

        {/* ── 01 · Ledger ──────────────────────────────────────────────── */}
        <section className="styx-admin-band">
          <BandHead n="01" index="Ledger" title="What is on the list." />
          <p className="styx-lede">
            Approving a wallet unlocks the developer view on{" "}
            <a className="styx-link" href="/sdk-demo">
              /sdk-demo
            </a>
            . It is a list held server-side, not an on-chain permission, and nothing here
            checks who controls the address.
          </p>

          <div className="styx-grid styx-grid-4 styx-admin-tiles" style={{ marginTop: "2rem" }}>
            <div className="styx-card">
              <p className="styx-card-label">Approved</p>
              <p className="styx-admin-figure">{whitelist.approved.length}</p>
              <p className="styx-card-note">Wallets that currently see the developer view.</p>
            </div>
            <div className="styx-card">
              <p className="styx-card-label">Pending</p>
              <p className="styx-admin-figure">{whitelist.pending.length}</p>
              <p className="styx-card-note">Requests waiting on a decision.</p>
            </div>
            <div className="styx-card">
              <p className="styx-card-label">Currently listed</p>
              <p className="styx-admin-figure">{listed}</p>
              <p className="styx-card-note">
                Approved plus pending, as stored right now. Not requests ever received.
              </p>
            </div>
            <div className="styx-card">
              <p className="styx-card-label">Approved share of listed</p>
              <p className="styx-admin-figure">
                {listed > 0 ? Math.round((whitelist.approved.length / listed) * 100) : 0}%
              </p>
              <p className="styx-card-note">
                Rejecting and revoking delete the row, so this is not an approval rate.
              </p>
            </div>
          </div>
        </section>

        {/* ── 02 · Add by hand ─────────────────────────────────────────── */}
        <section className="styx-admin-band">
          <BandHead n="02" index="Entry" title="Add a wallet by hand." />
          <div className="styx-panel">
            <div className="styx-panel-head">
              <p className="styx-overline">No request needed</p>
              <h3 className="styx-admin-h2" style={{ fontSize: "1.15rem" }}>
                Approve an address directly.
              </h3>
            </div>
            <div className="styx-panel-body">
              <form onSubmit={handleAddManual}>
                <div className="grid gap-5 sm:grid-cols-3">
                  <div className="styx-field">
                    <label className="styx-label" htmlFor="new-wallet">
                      Wallet address, required
                    </label>
                    <input
                      id="new-wallet"
                      className="styx-input styx-input-mono"
                      type="text"
                      value={newWallet}
                      onChange={(e) => setNewWallet(e.target.value)}
                      placeholder="7xK9f...8c2e"
                    />
                  </div>
                  <div className="styx-field">
                    <label className="styx-label" htmlFor="new-email">
                      Email
                    </label>
                    <input
                      id="new-email"
                      className="styx-input"
                      type="email"
                      value={newEmail}
                      onChange={(e) => setNewEmail(e.target.value)}
                      placeholder="dev@example.com"
                    />
                  </div>
                  <div className="styx-field">
                    <label className="styx-label" htmlFor="new-project">
                      Project
                    </label>
                    <input
                      id="new-project"
                      className="styx-input"
                      type="text"
                      value={newProject}
                      onChange={(e) => setNewProject(e.target.value)}
                      placeholder="Project name"
                    />
                  </div>
                </div>

                <div className="styx-btn-row" style={{ marginTop: "1.5rem" }}>
                  <button type="submit" className="styx-btn" disabled={!newWallet.trim()}>
                    <Plus size={14} aria-hidden="true" />
                    Add and approve
                  </button>
                </div>
              </form>

              <p className="styx-note" style={{ marginTop: "1.25rem" }}>
                Approving writes the wallet to the server list. It also emails the address
                and posts to Discord, but only if the server has Resend or a Discord webhook
                configured.
              </p>
            </div>
          </div>
        </section>

        {/* ── 03 · Pending ─────────────────────────────────────────────── */}
        {whitelist.pending.length > 0 && (
          <section className="styx-admin-band">
            <BandHead
              n="03"
              index="Pending"
              title={`${whitelist.pending.length} waiting on a decision.`}
            />
            <div className="styx-table-wrap">
              <table className="styx-table">
                <thead>
                  <tr>
                    <th>Wallet</th>
                    <th>Email</th>
                    <th>Project</th>
                    <th style={{ textAlign: "right" }}>Decision</th>
                  </tr>
                </thead>
                <tbody>
                  {whitelist.pending.map((entry) => (
                    <tr key={entry.wallet}>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <div className="flex items-center gap-2">
                          <span className="styx-mono styx-admin-strong">{entry.wallet}</span>
                          <button
                            type="button"
                            className="styx-btn-ghost styx-admin-icon-btn"
                            onClick={() => copyToClipboard(entry.wallet)}
                            title="Copy wallet address"
                            aria-label="Copy wallet address"
                          >
                            <Copy size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                      <td>{entry.email && <span className="styx-mono">{entry.email}</span>}</td>
                      <td>{entry.projectName && <span>{entry.projectName}</span>}</td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            className="styx-btn-ghost styx-admin-small-btn"
                            onClick={() =>
                              handleApprove(entry.wallet, entry.email, entry.projectName)
                            }
                          >
                            <Check
                              size={13}
                              aria-hidden="true"
                              style={{ color: "var(--styx-accent)" }}
                            />
                            Approve
                          </button>
                          <button
                            type="button"
                            className="styx-btn-ghost styx-admin-small-btn"
                            onClick={() => handleReject(entry.wallet)}
                          >
                            <X size={13} aria-hidden="true" />
                            Reject
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* ── 04 · Approved ────────────────────────────────────────────── */}
        <section className="styx-admin-band">
          <BandHead n="04" index="Approved" title="Approved wallets." />
          <p className="styx-note" style={{ margin: "-0.5rem 0 1.25rem" }}>
            {whitelist.approved.length} on the list. Revoking deletes the row.
          </p>
          {whitelist.approved.length === 0 ? (
            <p className="styx-note">No approved wallets yet.</p>
          ) : (
            <div className="styx-table-wrap">
              <table className="styx-table">
                <thead>
                  <tr>
                    <th>Wallet</th>
                    <th>Email</th>
                    <th>Project</th>
                    <th>Approved</th>
                    <th style={{ textAlign: "right" }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {whitelist.approved.map((entry) => (
                    <tr key={entry.wallet}>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <div className="flex items-center gap-2">
                          <span className="styx-mono styx-admin-strong">{entry.wallet}</span>
                          <button
                            type="button"
                            className="styx-btn-ghost styx-admin-icon-btn"
                            onClick={() => copyToClipboard(entry.wallet)}
                            title="Copy wallet address"
                            aria-label="Copy wallet address"
                          >
                            <Copy size={13} aria-hidden="true" />
                          </button>
                          <a
                            href={`https://solscan.io/account/${entry.wallet}?cluster=devnet`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="styx-btn-ghost styx-admin-icon-btn"
                            title="Open on Solscan, cluster devnet"
                            aria-label="Open on Solscan, cluster devnet"
                          >
                            <ExternalLink size={13} aria-hidden="true" />
                          </a>
                        </div>
                      </td>
                      <td>{entry.email && <span className="styx-mono">{entry.email}</span>}</td>
                      <td>{entry.projectName && <span>{entry.projectName}</span>}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <span className="styx-mono">
                          {new Date(entry.approvedAt).toLocaleDateString()}
                        </span>
                      </td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <button
                          type="button"
                          className="styx-btn-ghost styx-admin-small-btn"
                          onClick={() => handleRevoke(entry.wallet)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                          Revoke
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* ── Foot ─────────────────────────────────────────────────────── */}
        <div className="styx-footer-legal">
          <span>Styx Protocol &middot; internal tool, not a public page</span>
          <span>The list lives on the server. This tab holds only the password.</span>
        </div>
      </div>
    </StyxShell>
  );
}
