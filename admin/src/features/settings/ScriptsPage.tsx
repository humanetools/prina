/**
 * Settings › Scripts (84-IMPL) — what the scripts Prina delivers may do.
 *
 * A script written in Prina (a type's template script, a component's) reaches the site without a commit or
 * a review. This page is where the workspace says what such a script may do: nothing is checked until the
 * policy is switched on; then every script is held against it when it is saved, and — when the site lets
 * the runner in — while it runs. The table below is every script there is, with what it uses.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiErrorMessage } from "../../api/client";
import { Switch } from "../ctb/field-modal/ui";

type Mode = "off" | "report" | "enforce";
type Raw = "allow" | "sanitize" | "sandbox";
type Scope = "block" | "content";
interface Policy {
  mode: Mode;
  allow: string[];
  grants: Record<string, string[]>;
  origins: { net: string[]; embed: string[] };
  run: "page" | "runner";
  scope: Scope;
  strict: boolean;
  raw: Raw;
}
interface Unit {
  unit: string;
  kind: "type" | "partial";
  name: string;
  label: string;
  needs: string[];
  missing: string[];
  forbidden: Array<{ rule: string; api: string; line: number }>;
  undecided: number;
  parseError: string | null;
  ok: boolean;
  issues: string[];
}
interface Report {
  policy: Policy;
  capabilities: Record<string, string>;
  forbidden: Record<string, string>;
  units: Unit[];
}

const MODES: Array<{ value: Mode; label: string; hint: string }> = [
  { value: "off", label: "Off", hint: "Scripts are not checked. They reach the site as they are written." },
  { value: "report", label: "Report", hint: "Every script is checked when it is saved and the result is shown — nothing is refused." },
  { value: "enforce", label: "Enforce", hint: "A script that uses what is not open cannot be saved." },
];
const RAWS: Array<{ value: Raw; label: string; hint: string }> = [
  { value: "allow", label: "As written", hint: "The value is printed as markup, scripts included." },
  { value: "sanitize", label: "Remove what runs", hint: "The markup stays. Scripts, event handlers and script addresses are taken out." },
  { value: "sandbox", label: "In a frame of its own", hint: "The value runs in a sandboxed frame: it cannot reach the page, its cookies or its storage." },
];
const lines = (text: string) => text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
const same = (a: Policy, b: Policy) => JSON.stringify(a) === JSON.stringify(b);

export function ScriptsPage() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ["script-report"], queryFn: () => api<Report>("/api/templates/script-report") });
  const [draft, setDraft] = useState<Policy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (data) setDraft(data.policy);
  }, [data]);

  const policy = draft ?? data?.policy ?? null;
  const dirty = !!data && !!policy && !same(policy, data.policy);
  const set = (patch: Partial<Policy>) => policy && setDraft({ ...policy, ...patch });
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  /** A script fits the draft when everything it uses is open to all or to it, and nothing in it is forbidden */
  const fits = useMemo(() => {
    const m = new Map<string, string[]>();
    if (!data || !policy) return m;
    for (const u of data.units) m.set(u.unit, u.needs.filter((c) => !policy.allow.includes(c) && !(policy.grants[u.unit] ?? []).includes(c)));
    return m;
  }, [data, policy]);

  if (isLoading || !data || !policy) return <div className="muted">Loading…</div>;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      // a script with nothing granted is not listed
      const grants = Object.fromEntries(Object.entries(policy.grants).filter(([, v]) => v.length > 0));
      await api("/api/workspace-settings", { method: "PUT", body: { settings: { scripts: { ...policy, grants } } } });
      await qc.invalidateQueries({ queryKey: ["script-report"] });
      await qc.invalidateQueries({ queryKey: ["workspace-settings"] });
    } catch (e) {
      setError(apiErrorMessage(e, "The policy was not saved"));
    } finally {
      setSaving(false);
    }
  };
  const grant = (unit: string, capability: string) => set({ grants: { ...policy.grants, [unit]: toggle(policy.grants[unit] ?? [], capability) } });
  const usesNet = policy.allow.includes("net") || Object.values(policy.grants).some((g) => g.includes("net"));
  const usesEmbed = policy.allow.includes("embed") || Object.values(policy.grants).some((g) => g.includes("embed"));
  const off = policy.mode === "off";
  const unfit = data.units.filter((u) => (fits.get(u.unit) ?? []).length > 0 || u.forbidden.length > 0 || u.parseError).length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Scripts</h1>
          <span className="muted">
            What the scripts written in Prina may do on the site. A script works inside its own block without asking — anything beyond that is opened here.
          </span>
        </div>
        <button className="btn btn-primary" disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
      </div>
      {error && <div className="form-error" style={{ marginBottom: "var(--space-3)", maxWidth: "72rem" }}>{error}</div>}

      <div className="scripts-policy">
        <h3 className="section-title">Policy</h3>
        <div className="seg-filter scripts-seg" role="radiogroup" aria-label="Policy">
          {MODES.map((m) => (
            <button key={m.value} type="button" role="radio" aria-checked={policy.mode === m.value} className={policy.mode === m.value ? "active" : ""} onClick={() => set({ mode: m.value })}>{m.label}</button>
          ))}
        </div>
        <p className="widget-hint">{MODES.find((m) => m.value === policy.mode)!.hint}</p>

        {!off && (
          <>
            <Switch
              on={policy.strict}
              label="Refuse what cannot be checked"
              desc="Code that reaches the page through a computed name (window[name]) cannot be read by the check. With this on, such a script cannot be saved under Enforce."
              onToggle={() => set({ strict: !policy.strict })}
            />

            <h3 className="section-title" style={{ marginTop: "var(--space-5)" }}>On the site</h3>
            <p className="widget-hint">The check above happens when a script is saved. This is about the moment it runs.</p>
            <div className="seg-filter scripts-seg" role="radiogroup" aria-label="How scripts run on the site">
              <button type="button" role="radio" aria-checked={policy.run === "page"} className={policy.run === "page" ? "active" : ""} onClick={() => set({ run: "page" })}>As before</button>
              <button type="button" role="radio" aria-checked={policy.run === "runner"} className={policy.run === "runner" ? "active" : ""} onClick={() => set({ run: "runner" })}>Under the script runner</button>
            </div>
            {policy.run === "page" ? (
              <p className="widget-hint">Scripts reach the site as they are and run as the site&apos;s own code. Nothing about the site changes.</p>
            ) : (
              <>
                <p className="widget-hint">
                  Scripts are handed to the script runner (<code>/delivery/script-runner.js</code>), which keeps the policy while they run:
                  a call outside it is {policy.mode === "enforce" ? "refused" : "recorded"}. Pages Prina serves load the runner themselves. A site
                  that places Prina&apos;s HTML itself loads it once — the embed response names it in <code>scriptRunner</code>. The runner needs a
                  Content-Security-Policy that allows <code>&apos;unsafe-eval&apos;</code>; {policy.mode === "enforce" ? "where it is missing or cannot start, scripts do not run." : "where it is missing or cannot start, scripts run as before."}
                </p>
                <div className="seg-filter scripts-seg" role="radiogroup" aria-label="Where a script's line is drawn">
                  <button type="button" role="radio" aria-checked={policy.scope === "block"} className={policy.scope === "block" ? "active" : ""} onClick={() => set({ scope: "block" })}>Its own blocks</button>
                  <button type="button" role="radio" aria-checked={policy.scope === "content"} className={policy.scope === "content" ? "active" : ""} onClick={() => set({ scope: "content" })}>Everything Prina rendered</button>
                </div>
                <p className="widget-hint">
                  {policy.scope === "block"
                    ? "Each script sees only the blocks its own template rendered. Every script gets a realm of its own — about 15–20 ms each when the page starts."
                    : "A script sees all the markup Prina rendered, not the rest of the page. Scripts with the same grants share one realm — faster to start."}
                </p>
              </>
            )}
          </>
        )}

        <h3 className="section-title" style={{ marginTop: "var(--space-5)" }}>Markup printed as it is (<code>| raw</code>)</h3>
        <p className="widget-hint">A template prints a field as markup with <code>| raw</code> — an embed code an author pasted. This applies whether the policy above is on or off.</p>
        <div className="seg-filter scripts-seg" role="radiogroup" aria-label="Raw output">
          {RAWS.map((r) => (
            <button key={r.value} type="button" role="radio" aria-checked={policy.raw === r.value} className={policy.raw === r.value ? "active" : ""} onClick={() => set({ raw: r.value })}>{r.label}</button>
          ))}
        </div>
        <p className="widget-hint">{RAWS.find((r) => r.value === policy.raw)!.hint}</p>
      </div>

      <h3 className="section-title" style={{ marginTop: "var(--space-5)" }}>Open to every script</h3>
      <p className="widget-hint">Beyond its own block. Leave these closed and open them per script below — a capability open to all is open to a script nobody has looked at.</p>
      <div className="scripts-caps">
        {Object.entries(data.capabilities).map(([name, text]) => (
          <label key={name} className="scripts-cap">
            <input type="checkbox" checked={policy.allow.includes(name)} onChange={() => set({ allow: toggle(policy.allow, name) })} />
            <span><code>{name}</code><span className="muted"> — {text}</span></span>
          </label>
        ))}
      </div>
      {(usesNet || usesEmbed) && (
        <div className="scripts-origins">
          {usesNet && (
            <label className="field">
              <span className="field-label">Addresses the network may reach (<code>net</code>)</span>
              <input value={policy.origins.net.join(", ")} placeholder="https://api.example.com" onChange={(e) => set({ origins: { ...policy.origins, net: lines(e.target.value) } })} />
              <span className="widget-hint">The site&apos;s own address is always allowed. Scheme and host, no path.</span>
            </label>
          )}
          {usesEmbed && (
            <label className="field">
              <span className="field-label">Addresses scripts and frames may load from (<code>embed</code>)</span>
              <input value={policy.origins.embed.join(", ")} placeholder="https://www.youtube.com" onChange={(e) => set({ origins: { ...policy.origins, embed: lines(e.target.value) } })} />
            </label>
          )}
        </div>
      )}

      <h3 className="section-title" style={{ marginTop: "var(--space-5)" }}>
        Scripts <span className="muted" style={{ fontWeight: 400 }}>· {data.units.length}{data.units.length > 0 && ` · ${unfit === 0 ? "all fit" : `${unfit} do not fit`}`}</span>
      </h3>
      <p className="widget-hint">Every type and component that has a script, with what it uses beyond its own block. Tick a capability to open it for that script only.</p>
      <table className="data-table scripts-table">
        <thead>
          <tr><th>Script</th><th>Uses beyond its block</th><th>Status</th></tr>
        </thead>
        <tbody>
          {data.units.map((u) => {
            const missing = fits.get(u.unit) ?? [];
            const bad = u.forbidden.length > 0 || !!u.parseError;
            return (
              <tr key={u.unit}>
                <td>
                  <div>{u.label}</div>
                  <div className="muted scripts-unit">{u.kind === "type" ? "Type" : "Component"} · <code>{u.name}</code></div>
                </td>
                <td>
                  {u.needs.length === 0 && u.forbidden.length === 0 && !u.parseError && <span className="muted">Nothing — it stays inside its block</span>}
                  {u.needs.map((c) => {
                    const all = policy.allow.includes(c);
                    return (
                      <label key={c} className="scripts-grant" title={data.capabilities[c]}>
                        <input type="checkbox" checked={all || (policy.grants[u.unit] ?? []).includes(c)} disabled={all} onChange={() => grant(u.unit, c)} />
                        <code>{c}</code>{all && <span className="muted"> (open to all)</span>}
                      </label>
                    );
                  })}
                  {u.forbidden.map((f, i) => (
                    <div key={i} className="scripts-forbidden">{f.api} <span className="muted">· line {f.line} · never allowed</span></div>
                  ))}
                  {u.parseError && <div className="scripts-forbidden">Does not parse <span className="muted">· {u.parseError}</span></div>}
                  {u.undecided > 0 && <div className="muted scripts-unit">{u.undecided} place{u.undecided === 1 ? "" : "s"} the check cannot read</div>}
                </td>
                <td>
                  {bad ? <span className="pill pill-denied" style={{ marginLeft: 0 }}>Not allowed</span>
                    : missing.length > 0 ? <span className="pill pill-review" style={{ textTransform: "none" }}>Needs {missing.join(", ")}</span>
                    : <span className="pill pill-published">Fits</span>}
                </td>
              </tr>
            );
          })}
          {data.units.length === 0 && <tr><td colSpan={3} className="muted">No type or component has a script yet.</td></tr>}
        </tbody>
      </table>
    </>
  );
}
