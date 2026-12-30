/**
 * Settings › Webhooks (70-IMPL) — tell a system outside Prina that content changed.
 *
 * A front end that caches or pre-builds pages has to hear when an entry goes live, changes while live, is
 * taken down or deleted. A webhook is where that notice goes: a signed POST, retried until it is answered.
 * The list shows whether each one is working; a row opens its settings and what was sent lately.
 */
import { useState } from "react";
import { IconPlus, IconRefresh, IconSend, IconTrash } from "@tabler/icons-react";
import { api, apiErrorMessage } from "../../api/client";
import type { Webhook, WebhookDelivery } from "../../api/types";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { DataTable } from "../../components/common/DataTable";
import { EmptyHero, EntryListArt } from "../../components/common/EmptyHero";
import { IssuedTokenModal } from "../../components/common/IssuedTokenModal";
import { Modal } from "../../components/common/Modal";
import { useContentTypes, useInvalidatingMutation, useWebhookDeliveries, useWebhooks } from "../../hooks/queries";
import { formatDate } from "../content-manager/format";

/** What each event means, in the words of someone watching the public site */
const EVENT_TEXT: Record<string, { label: string; hint: string }> = {
  "entry.published": { label: "Published", hint: "An entry went live" },
  "entry.updated": { label: "Updated", hint: "A live entry changed — its fields, SEO or filing" },
  "entry.unpublished": { label: "Unpublished", hint: "A live entry was taken down" },
  "entry.deleted": { label: "Deleted", hint: "A live entry was deleted" },
  "form.submitted": { label: "Form submitted", hint: "A visitor sent a form — the event names the submission, it does not carry it" },
};
const eventLabel = (e: string) => EVENT_TEXT[e]?.label ?? e;

function StatusPill({ status, attempts }: { status: string; attempts?: number }) {
  if (status === "delivered") return <span className="pill pill-published">Delivered</span>;
  if (status === "failed") return <span className="pill pill-denied" style={{ marginLeft: 0 }}>Failed</span>;
  return <span className={attempts ? "pill pill-review" : "pill pill-draft"}>{attempts ? "Retrying" : "Waiting"}</span>;
}

interface Draft {
  name: string;
  url: string;
  events: string[];
  typeUids: string[] | null;
}

/** The fields a webhook is made of — shared by "add" and the settings of an existing one */
function WebhookFields({ draft, onChange, allEvents, focusName }: { draft: Draft; onChange(d: Draft): void; allEvents: string[]; focusName?: boolean }) {
  const { data: types } = useContentTypes();
  const limited = draft.typeUids !== null;
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  return (
    <div className="webhook-fields">
      <label className="field">
        <span>Name</span>
        <input type="text" value={draft.name} placeholder="Storefront" autoFocus={focusName} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
      </label>
      <label className="field">
        <span>Address</span>
        <input type="url" className="mono" value={draft.url} placeholder="https://www.example.com/api/revalidate" onChange={(e) => onChange({ ...draft, url: e.target.value })} />
        <span className="widget-hint" style={{ fontWeight: 400 }}>Prina sends a POST here. Anything but a 2xx answer is tried again for about seven hours.</span>
      </label>
      <div className="field">
        <span>Send when an entry is</span>
        <div className="webhook-events">
          {allEvents.map((e) => (
            <label key={e} className="check-row">
              <input type="checkbox" checked={draft.events.includes(e)} onChange={() => onChange({ ...draft, events: toggle(draft.events, e) })} />
              <span>{eventLabel(e)}</span>
              <span className="widget-hint">{EVENT_TEXT[e]?.hint}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="field">
        <span>Content types</span>
        <div className="switch-row">
          <button
            type="button" role="switch" aria-checked={limited} aria-label="Only some content types"
            className={limited ? "switch on" : "switch"}
            onClick={() => onChange({ ...draft, typeUids: limited ? null : [] })}
          >
            <span className="switch-knob" />
          </button>
          <span className="switch-row-text">
            <span className="switch-row-label">Only some content types</span>
            <span className="switch-row-desc">{limited ? "Changes to the types picked below are sent." : "Off — changes to every content type are sent."}</span>
          </span>
        </div>
        {limited && (
          <div className="chip-row webhook-types">
            {(types ?? []).map((ct) => {
              const on = draft.typeUids!.includes(ct.uid);
              return (
                <button
                  key={ct.uid} type="button" aria-pressed={on}
                  className={on ? "chip chip-toggle on" : "chip chip-toggle"}
                  onClick={() => onChange({ ...draft, typeUids: toggle(draft.typeUids!, ct.uid) })}
                >
                  {ct.name}
                </button>
              );
            })}
            {types && types.length === 0 && <span className="widget-hint">No content types yet.</span>}
          </div>
        )}
      </div>
    </div>
  );
}

const valid = (d: Draft) => !!d.name.trim() && /^https?:\/\/\S+$/.test(d.url.trim()) && d.events.length > 0 && (d.typeUids === null || d.typeUids.length > 0);
const bodyOf = (d: Draft) => ({ name: d.name.trim(), url: d.url.trim(), events: d.events, typeUids: d.typeUids });

function AddWebhookModal({ allEvents, onClose, onCreated }: { allEvents: string[]; onClose(): void; onCreated(secret: string): void }) {
  const [draft, setDraft] = useState<Draft>({ name: "", url: "", events: allEvents, typeUids: null });
  const [error, setError] = useState<string | null>(null);
  const create = useInvalidatingMutation(
    (d: Draft) => api<{ secret: string }>("/api/webhooks", { method: "POST", body: bodyOf(d) }),
    [["webhooks"]],
  );
  return (
    <Modal title="Add webhook" onClose={onClose}>
      <WebhookFields draft={draft} onChange={setDraft} allEvents={allEvents} focusName />
      {error && <div className="form-error" style={{ marginTop: "var(--space-3)" }}>{error}</div>}
      <div className="row-gap" style={{ marginTop: "var(--space-5)", justifyContent: "flex-end" }}>
        <button type="button" className="btn dialog-cancel" onClick={onClose}>Cancel</button>
        <button
          type="button" className="btn btn-primary" disabled={!valid(draft) || create.isPending}
          onClick={() => {
            setError(null);
            create.mutate(draft, { onSuccess: (r) => onCreated(r.secret), onError: (e) => setError(apiErrorMessage(e, "Could not add the webhook")) });
          }}
        >
          Add webhook
        </button>
      </div>
    </Modal>
  );
}

function deliveryNote(d: WebhookDelivery): string {
  if (d.status === "delivered") return "";
  if (d.status === "pending" && d.attempts > 0) return `${d.error ?? "No answer"} — next try ${formatDate(d.nextAttemptAt)}`;
  return d.error ?? "";
}

function WebhookModal({ hook, allEvents, onClose, onSecret }: { hook: Webhook; allEvents: string[]; onClose(): void; onSecret(secret: string): void }) {
  const [draft, setDraft] = useState<Draft>({ name: hook.name, url: hook.url, events: hook.events, typeUids: hook.typeUids });
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const { data } = useWebhookDeliveries(hook.id);
  const keys = [["webhooks"], ["webhook-deliveries", hook.id]];
  const save = useInvalidatingMutation((d: Draft) => api(`/api/webhooks/${hook.id}`, { method: "PATCH", body: bodyOf(d) }), keys);
  const sendTest = useInvalidatingMutation(
    () => api<{ ok: boolean; responseStatus: number | null; error: string | null }>(`/api/webhooks/${hook.id}/test`, { method: "POST" }),
    keys,
  );
  const roll = useInvalidatingMutation(() => api<{ secret: string }>(`/api/webhooks/${hook.id}/secret`, { method: "POST" }), keys);
  const again = useInvalidatingMutation(
    (deliveryId: string) => api(`/api/webhooks/${hook.id}/deliveries/${deliveryId}/redeliver`, { method: "POST" }),
    keys,
  );
  const changed = JSON.stringify(bodyOf(draft)) !== JSON.stringify({ name: hook.name, url: hook.url, events: hook.events, typeUids: hook.typeUids });

  return (
    <Modal title={hook.name} onClose={onClose} wide>
      <div className="webhook-modal">
        <section>
          <WebhookFields draft={draft} onChange={setDraft} allEvents={allEvents} />
          {error && <div className="form-error" style={{ marginTop: "var(--space-3)" }}>{error}</div>}
          <div className="row-gap wrap" style={{ marginTop: "var(--space-4)" }}>
            <button
              type="button" className="btn btn-primary" disabled={!changed || !valid(draft) || save.isPending}
              onClick={() => {
                setError(null);
                save.mutate(draft, { onSuccess: onClose, onError: (e) => setError(apiErrorMessage(e, "Could not save")) });
              }}
            >
              Save
            </button>
            <button
              type="button" className="btn" disabled={sendTest.isPending}
              onClick={() => {
                setTest(null);
                sendTest.mutate(undefined, {
                  onSuccess: (r) => setTest({ ok: r.ok, text: r.ok ? `Answered ${r.responseStatus}` : (r.error ?? "No answer") }),
                  onError: (e) => setTest({ ok: false, text: apiErrorMessage(e, "Could not send the test") }),
                });
              }}
            >
              <IconSend size="1.5rem" /> {sendTest.isPending ? "Sending…" : "Send test"}
            </button>
            <button
              type="button" className="btn"
              onClick={async () => {
                if (!(await confirmDialog("Replace the signing secret? Requests signed with the old one stop verifying at once.", { confirmLabel: "Replace", danger: true }))) return;
                roll.mutate(undefined, { onSuccess: (r) => onSecret(r.secret), onError: (e) => setError(apiErrorMessage(e, "Could not replace the secret")) });
              }}
            >
              <IconRefresh size="1.5rem" /> Roll secret
            </button>
            {test && <span className={test.ok ? "widget-hint" : "widget-hint danger"}>{test.ok ? "Test delivered" : "Test failed"} — {test.text}</span>}
          </div>
          <p className="widget-hint" style={{ marginTop: "var(--space-4)" }}>
            Each request carries <code>X-Prina-Signature: t=…,v1=…</code> — <code>v1</code> is the HMAC-SHA256 of <code>t.body</code> with the signing
            secret. The body names the entry (<code>id</code>, <code>typeUid</code>, <code>locale</code>); read its content from the delivery API.
          </p>
        </section>

        <section>
          <h3 className="section-title">Recent deliveries</h3>
          <DataTable
            columns={[
              { key: "at", title: "Sent", width: "15rem", render: (d: WebhookDelivery) => formatDate(d.createdAt) },
              { key: "event", title: "Event", width: "12rem", render: (d) => (d.event === "ping" ? "Test" : eventLabel(d.event)) },
              { key: "entry", title: "Entry", width: "26rem", render: (d) => (d.data.entry ? <span className="mono">{d.data.entry.typeUid} · {d.data.entry.id.slice(0, 8)}{d.data.entry.locale ? ` · ${d.data.entry.locale}` : ""}</span> : <span className="muted">—</span>) },
              { key: "status", title: "Status", width: "10rem", render: (d) => <StatusPill status={d.status} attempts={d.attempts} /> },
              { key: "answer", title: "Answer", width: "8rem", render: (d) => d.responseStatus ?? <span className="muted">—</span> },
              { key: "note", title: "", render: (d) => <span className="widget-hint">{deliveryNote(d)}</span> },
              {
                key: "again", title: "", width: "10rem", stopRowClick: true,
                render: (d) => d.status === "failed" && d.event !== "ping"
                  ? <button type="button" className="link-btn" onClick={() => again.mutate(d.id)}>Send again</button>
                  : null,
              },
            ]}
            rows={data?.deliveries ?? []}
            rowKey={(d) => d.id}
            emptyText="Nothing sent yet. Publish an entry, or send a test."
          />
        </section>
      </div>
    </Modal>
  );
}

export function WebhooksPage() {
  const { data, error: loadError } = useWebhooks();
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const hooks = data?.webhooks ?? [];
  const allEvents = data?.events ?? [];
  const open = hooks.find((h) => h.id === openId) ?? null;
  const setEnabled = useInvalidatingMutation(
    (v: { id: string; enabled: boolean }) => api(`/api/webhooks/${v.id}`, { method: "PATCH", body: { enabled: v.enabled } }),
    [["webhooks"]],
  );
  const remove = useInvalidatingMutation((id: string) => api(`/api/webhooks/${id}`, { method: "DELETE" }), [["webhooks"]]);
  const addButton = (
    <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
      <IconPlus size="1.5rem" /> Add webhook
    </button>
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Webhooks</h1>
          <span className="muted">
            Tell your site that content changed. When an entry goes live, changes or goes away, Prina sends a signed POST to each address here.
          </span>
        </div>
        {hooks.length > 0 && addButton}
      </div>

      {loadError && <div className="form-error">{apiErrorMessage(loadError, "Could not load the webhooks")}</div>}

      {data && hooks.length === 0 && (
        <EmptyHero
          art={<EntryListArt />}
          title="Keep your site in step"
          copy="A site that caches or pre-builds its pages needs to hear when content changes. Add the address it listens on — a revalidate route, a build hook — and Prina calls it on every publish."
          actions={addButton}
        />
      )}

      {hooks.length > 0 && (
        <section style={{ marginTop: "var(--space-5)" }}>
          <DataTable
            columns={[
              {
                key: "name", title: "Name", sortValue: (h: Webhook) => h.name,
                render: (h) => (
                  <div className="webhook-name">
                    <span>{h.name}</span>
                    <span className="mono muted">{h.url}</span>
                  </div>
                ),
              },
              {
                key: "events", title: "Sends", width: "38rem",
                render: (h) => (
                  <div className="chip-row">
                    {h.events.map((e) => <span key={e} className="chip chip-sm">{eventLabel(e)}</span>)}
                    {h.typeUids && <span className="chip chip-sm">{h.typeUids.length} {h.typeUids.length === 1 ? "type" : "types"}</span>}
                  </div>
                ),
              },
              {
                key: "last", title: "Last delivery", width: "22rem", sortValue: (h) => h.lastDelivery?.at ?? "",
                render: (h) => h.lastDelivery ? (
                  <div className="row-gap">
                    <StatusPill status={h.lastDelivery.status} attempts={h.lastDelivery.status === "pending" && h.lastDelivery.error ? 1 : 0} />
                    <span className="muted">{formatDate(h.lastDelivery.at)}</span>
                    {h.failedLastDay > 0 && h.lastDelivery.status !== "failed" && <span className="widget-hint danger">{h.failedLastDay} failed today</span>}
                  </div>
                ) : <span className="muted">Nothing sent yet</span>,
              },
              {
                key: "on", title: "On", width: "7rem", stopRowClick: true,
                render: (h) => (
                  <button
                    type="button" role="switch" aria-checked={h.enabled} aria-label={`Send to ${h.name}`}
                    className={h.enabled ? "switch on" : "switch"}
                    onClick={() => setEnabled.mutate({ id: h.id, enabled: !h.enabled })}
                  >
                    <span className="switch-knob" />
                  </button>
                ),
              },
              {
                key: "actions", title: "", width: "6rem", stopRowClick: true,
                render: (h) => (
                  <button
                    type="button" className="btn btn-ghost btn-icon" aria-label={`Remove ${h.name}`}
                    onClick={async () => { if (await confirmDialog(`Remove the webhook '${h.name}'?`, { confirmLabel: "Remove", danger: true })) remove.mutate(h.id); }}
                  >
                    <IconTrash size="1.4rem" />
                  </button>
                ),
              },
            ]}
            rows={hooks}
            rowKey={(h) => h.id}
            onRowClick={(h) => setOpenId(h.id)}
          />
        </section>
      )}

      {adding && (
        <AddWebhookModal
          allEvents={allEvents}
          onClose={() => setAdding(false)}
          onCreated={(s) => { setAdding(false); setSecret(s); }}
        />
      )}
      {open && !secret && (
        <WebhookModal hook={open} allEvents={allEvents} onClose={() => setOpenId(null)} onSecret={(s) => { setOpenId(null); setSecret(s); }} />
      )}
      {secret && (
        <IssuedTokenModal
          title="Signing secret — shown only now"
          token={secret}
          hint="Give it to the receiving side: it verifies each request's X-Prina-Signature with it."
          onDone={() => setSecret(null)}
        />
      )}
    </>
  );
}
