/** Agents & tokens (P10) — stat cards + per-plane token cards (2 columns) */
import { useState } from "react";
import { IconPlus } from "@tabler/icons-react";
import { api, ApiError } from "../../api/client";
import type { McpToken } from "../../api/types";
import { Link } from "react-router-dom";
import { ScopeChips } from "./ScopeMatrix";
import { GrantChips } from "../settings/GrantRows";
import { useInvalidatingMutation, useMcpTokens, useRoles } from "../../hooks/queries";
import { Modal } from "../../components/common/Modal";
import { formatDate } from "../content-manager/format";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { IssuedTokenModal } from "../../components/common/IssuedTokenModal";
import { adminEe } from "../../ee-loader";
import { DataTable } from "../../components/common/DataTable";

export function TokensSection() {
  const { data: tokens } = useMcpTokens();
  const { data: roles } = useRoles();
  const [createOpen, setCreateOpen] = useState(false);
  const [issued, setIssued] = useState<string | null>(null);

  const revoke = useInvalidatingMutation(
    (id: string) => api(`/api/mcp/tokens/${id}`, { method: "DELETE" }),
    [["mcp-tokens"]],
  );

  // 67-IMPL: tokens people issued, and apart from them what MCP clients got by signing in (connections)
  const issuedTokens = (tokens ?? []).filter((t) => t.issuedVia !== "oauth");
  const connections = (tokens ?? []).filter((t) => t.issuedVia === "oauth" && !t.revokedAt);
  const active = issuedTokens.filter((t) => !t.revokedAt);
  const stats: Array<[string, string]> = [
    ["Active Agent", String(active.length)],
    ["Management", String(active.filter((t) => t.plane === "management").length)],
    ["Delivery", String(active.filter((t) => t.plane === "delivery").length)],
    ["Connected clients", String(connections.length)],
  ];

  const roleName = (id: string | null) =>
    roles?.find((r) => r.id === id)?.name ?? (id ? id.slice(0, 8) : "—");

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Agents · tokens</h1>
          <span className="muted">
            AI agents operate through MCP with the same permission model as people — and a narrower ceiling.
          </span>
        </div>
        <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
          <IconPlus size="1.5rem" /> Issue token
        </button>
      </div>

      <div className="stat-grid">
        {stats.map(([label, value]) => (
          <div key={label} className="stat-card">
            <div className="stat-label">{label}</div>
            <div className="stat-value">{value}</div>
          </div>
        ))}
      </div>

      {/* One token per row: who it is, what it may do, when it was last used, its state */}
      <div className="token-list">
        {issuedTokens.length > 0 && (
          <div className="token-row token-row-head" aria-hidden>
            <span>Agent</span>
            <span>Plane</span>
            <span>Role</span>
            <span>Access</span>
            <span>Last used</span>
            <span>Status</span>
            <span />
          </div>
        )}
        {issuedTokens.map((tk: McpToken) => (
          <div key={tk.id} className={tk.revokedAt ? "token-row revoked" : "token-row"}>
            <span className="token-who">
              <span className="token-dot" />
              <span className="token-name">mcp:{tk.name}</span>
            </span>
            <span><span className="scope-chip">{tk.plane}</span></span>
            <span>
              {tk.plane === "management"
                ? (tk.roleId ? <span className="scope-chip">{roleName(tk.roleId)}</span> : <span className="muted">—</span>)
                : <span className="scope-chip">read-only</span>}
            </span>
            <span className="token-cell token-access">
              {tk.plane === "management" ? (
                tk.grants && tk.grants.length > 0
                  ? <GrantChips grants={tk.grants} />
                  : tk.scopes && Object.keys(tk.scopes).length > 0
                    ? <ScopeChips scopes={tk.scopes} />
                    : <span className="muted">MCP only</span>
              ) : (
                <span className="scope-chips">
                  <span className="scope-chip">published</span>
                  {tk.localeScope && <span className="scope-chip">{tk.localeScope}</span>}
                  {(tk.knowledgeScope ?? []).map((k) => <span key={k} className="scope-chip">{k}</span>)}
                </span>
              )}
            </span>
            <span className="token-cell">{tk.lastUsedAt ? formatDate(tk.lastUsedAt) : "Unused"}</span>
            <span>
              <span className={tk.revokedAt ? "pill pill-draft" : "pill pill-published"}>
                {tk.revokedAt ? "Revoked" : "Active"}
              </span>
            </span>
            <span className="token-row-action">
              {!tk.revokedAt && (
                <button
                  className="btn btn-sm btn-danger"
                  onClick={async () => {
                    if (await confirmDialog(`Revoke the token '${tk.name}'?`, { confirmLabel: "Revoke", danger: true })) revoke.mutate(tk.id);
                  }}
                >
                  Revoke
                </button>
              )}
            </span>
          </div>
        ))}
        {issuedTokens.length === 0 && (
          <div className="empty-state">
            <p>No tokens issued yet.</p>
          </div>
        )}
      </div>

      <p className="widget-hint" style={{ marginTop: "var(--space-4)" }}>
        Endpoints: <code>POST /mcp/management</code> · <code>POST /mcp/delivery</code>
        {" "}(Streamable HTTP, Authorization: Bearer).
        Management follows the bound role's permissions and workflow guards —
        "AI up to draft" is configured by removing publish from the role.
      </p>
      {/* 67-IMPL — what MCP clients got by signing in: connections, not credentials someone manages */}
      <section className="connected-clients">
        <div className="page-head">
          <div>
            <h2>Connected clients</h2>
            <span className="muted">
              MCP clients (Claude, ChatGPT, Claude Code…) that someone signed in. A connection left unused for 30 days is
              closed by itself — the client signs in again the next time it is used.
            </span>
          </div>
        </div>
        <DataTable<McpToken>
          rows={connections}
          rowKey={(tk) => tk.id}
          emptyText="No client is connected by sign-in."
          columns={[
            { key: "client", title: "Client", sortValue: (tk) => tk.client ?? tk.name, render: (tk) => <span className="mono" title={`mcp:${tk.name}`}>{tk.client ?? tk.name}</span> },
            { key: "by", title: "Signed in by", width: "16rem", sortValue: (tk) => tk.createdByName ?? "", render: (tk) => tk.createdByName ?? <span className="muted">—</span> },
            {
              key: "role", title: "Role", width: "14rem", sortValue: (tk) => (tk.plane === "management" ? roleName(tk.roleId) : "read-only"),
              render: (tk) => <span className="scope-chip">{tk.plane === "management" ? roleName(tk.roleId) : "read-only"}</span>,
            },
            { key: "connected", title: "Connected", width: "14rem", sortValue: (tk) => tk.createdAt, render: (tk) => formatDate(tk.createdAt) },
            { key: "lastUsed", title: "Last used", width: "14rem", sortValue: (tk) => tk.lastUsedAt ?? "", render: (tk) => (tk.lastUsedAt ? formatDate(tk.lastUsedAt) : <span className="muted">Unused</span>) },
            {
              key: "actions", title: "", width: "11rem", stopRowClick: true,
              render: (tk) => (
                <button
                  className="link-btn danger"
                  onClick={async () => {
                    if (await confirmDialog(`Disconnect '${tk.client ?? tk.name}'? The client has to sign in again.`, { confirmLabel: "Disconnect", danger: true })) revoke.mutate(tk.id);
                  }}
                >
                  Disconnect
                </button>
              ),
            },
          ]}
        />
      </section>

      <p className="widget-hint">
        Tokens issued here are for MCP agents and carry no REST access. For external admin pages and
        integrations that call the REST API, issue an <Link to="/settings/access-tokens">access token</Link>
        (Settings › Access tokens) — same credential type, with resource × read/edit scopes.
      </p>

      {createOpen && (
        <CreateTokenModal
          onClose={() => setCreateOpen(false)}
          onIssued={(token) => { setIssued(token); setCreateOpen(false); }}
        />
      )}
      {issued && (
        <IssuedTokenModal token={issued} hint="Store it somewhere safe." onDone={() => setIssued(null)} />
      )}
    </>
  );
}

function CreateTokenModal({
  onClose,
  onIssued,
}: {
  onClose(): void;
  onIssued(token: string): void;
}) {
  const { data: roles } = useRoles();
  const [form, setForm] = useState({ plane: "management", name: "", roleId: "" });
  const [error, setError] = useState<string | null>(null);
  const [knowledgeScope, setKnowledgeScope] = useState<string[]>([]);
  const KnowledgeScope = adminEe?.TokenKnowledgeScope;
  // 59-IMPL: tool groups an agent gets only when asked for — AI provider settings, issuing delivery tokens
  const [optIn, setOptIn] = useState<{ ai: boolean; tokens: boolean }>({ ai: false, tokens: false });
  const optInScopes = { ...(optIn.ai ? { ai: "edit" } : {}), ...(optIn.tokens ? { tokens: "edit" } : {}) };
  // MCP-only: scopes {} — REST access is issued in Settings › Access tokens. The opt-in groups ride on scopes too.
  const create = useInvalidatingMutation(
    () =>
      api<{ token: string }>("/api/mcp/tokens", {
        method: "POST",
        body: {
          plane: form.plane,
          name: form.name,
          ...(form.plane === "management" ? { roleId: form.roleId, scopes: optInScopes } : knowledgeScope.length > 0 ? { knowledgeScope } : {}),
        },
      }),
    [["mcp-tokens"]],
  );

  return (
    <Modal title="Issue MCP token" onClose={onClose}>
      <div className="form-fields">
        <label className="field"><span>Plane</span>
          <select value={form.plane} onChange={(e) => setForm({ ...form, plane: e.target.value })}>
            <option value="management">Management (operations — write)</option>
            <option value="delivery">Delivery (serving — read only)</option>
          </select>
        </label>
        <label className="field"><span>Agent name (recorded as mcp:name in the audit log)</span>
          <input value={form.name} placeholder="e.g. ops-01"
            onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        {form.plane === "management" && (
          <>
            <label className="field"><span>Role binding (runs with these permissions)</span>
              <select value={form.roleId} onChange={(e) => setForm({ ...form, roleId: e.target.value })}>
                <option value="">Select…</option>
                {(roles ?? []).map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </label>
            <div className="field">
              <span>Also let this agent</span>
              <label className="check-row">
                <input type="checkbox" checked={optIn.ai} onChange={(e) => setOptIn({ ...optIn, ai: e.target.checked })} />
                Set AI providers (models, embeddings, keys)
              </label>
              <label className="check-row">
                <input type="checkbox" checked={optIn.tokens} onChange={(e) => setOptIn({ ...optIn, tokens: e.target.checked })} />
                Issue and revoke delivery (read-only) tokens
              </label>
              <span className="widget-hint" style={{ fontWeight: 400 }}>Off by default. The role still decides — it needs the settings and MCP permissions.</span>
            </div>
          </>
        )}
        {form.plane === "delivery" && KnowledgeScope && <KnowledgeScope value={knowledgeScope} onChange={setKnowledgeScope} />}
        {error && <div className="form-error">{error}</div>}
        <button className="btn btn-primary btn-block"
          disabled={!form.name || (form.plane === "management" && !form.roleId)}
          onClick={() =>
            create.mutate(undefined, {
              onSuccess: (r) => onIssued(r.token),
              onError: (e) => setError(e instanceof ApiError ? e.message : "Issue failed"),
            })
          }>
          Issue
        </button>
      </div>
    </Modal>
  );
}
