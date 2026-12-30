/**
 * Entry edit page — the default language was published with other values (87-IMPL). Right under each field it
 * concerns: what the source said when this version was last in step with it, and what it says now. Nothing was
 * changed here; the notice goes when the field is edited (and re-published), translated again or dismissed.
 */
import { createContext, useContext, useState, type ReactNode } from "react";
import { IconAlertTriangle, IconCheck, IconPhoto, IconSparkles } from "@tabler/icons-react";
import { api, ApiError } from "../../api/client";
import { FieldType, type ComponentDef, type EntryDetail, type FieldDef, type SourceChange } from "../../api/types";
import { useAsset, useComponents, useContentTypes, useEntry, useTaxonomyTree } from "../../hooks/queries";
import { compareTexts, type Part, type Row } from "../../lib/compare-text";
import { assetThumbUrl } from "../media/AssetGrid";
import { entryLabel, formatDate } from "./format";
import { compareBlocks, richtextLines, sameValue } from "./source-compare";
import { sourceValueFor } from "./source-merge";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { buildFieldRows } from "./translatable";

export const SEO_LABELS: Record<string, string> = {
  metaTitle: "Meta title", metaDescription: "Meta description", keywords: "Keywords", canonical: "Canonical URL",
  ogImage: "OG image", ogTitle: "OG title", ogDescription: "OG description", noindex: "noindex",
};
const SEO = "$seo.";
export const isSeoChange = (c: SourceChange) => c.field.startsWith(SEO);

// ── Before / now ────────────────────────────────────────────

/** A block that came or went has one side only */
const OneSide = createContext<"was" | "now" | null>(null);

function Sides({ was, now }: { was: ReactNode; now: ReactNode }) {
  const only = useContext(OneSide);
  if (only) return <div className="source-sides one"><div className={`source-side ${only}`}>{only === "was" ? was : now}</div></div>;
  return (
    <dl className="source-sides">
      <dt>Before</dt><dd className="source-side was">{was}</dd>
      <dt>Now</dt><dd className="source-side now">{now}</dd>
    </dl>
  );
}
const Empty = () => <span className="muted">(empty)</span>;
const Marked = ({ parts }: { parts: Part[] }) => <>{parts.map((p, i) => (p.same ? <span key={i}>{p.text}</span> : <mark key={i}>{p.text}</mark>))}</>;
const unchanged = (r: Row) => !!r.left && !!r.right && [...r.left, ...r.right].every((p) => p.same);

function TextChange({ was, now }: { was: string; now: string }) {
  const [all, setAll] = useState(false);
  if (was === now) return <p className="source-note">The text is the same — only its formatting changed.</p>;
  if (!was || !now) return <Sides was={was ? <Marked parts={[{ text: was, same: false }]} /> : <Empty />} now={now ? <Marked parts={[{ text: now, same: false }]} /> : <Empty />} />;
  const { rows } = compareTexts(was, now);
  const hidden = rows.filter(unchanged).length;
  const shown = all || rows.length === 1 ? rows : rows.filter((r) => !unchanged(r));
  const side = (of: "left" | "right") =>
    shown.map((r, i) => (r[of] ? <div key={i} className="source-line"><Marked parts={r[of]!} /></div> : null)).filter(Boolean);
  const left = side("left"), right = side("right");
  return (
    <>
      <Sides was={left.length ? left : <span className="muted">(not there)</span>} now={right.length ? right : <span className="muted">(removed)</span>} />
      {rows.length > 1 && hidden > 0 && (
        <button type="button" className="link-btn" onClick={() => setAll(!all)}>
          {all ? "Show only what changed" : `Show the whole text (${hidden} unchanged ${hidden === 1 ? "line" : "lines"})`}
        </button>
      )}
    </>
  );
}

function AssetName({ id, alt }: { id: string; alt?: string | null }) {
  const { data: asset } = useAsset(id);
  const thumb = asset ? assetThumbUrl(asset) : null;
  return (
    <span className="asset-chip">
      {thumb ? <img src={thumb} alt="" /> : <IconPhoto size="1.6rem" />}
      <span className="asset-chip-name">{asset?.filename ?? id.slice(0, 8)}{alt ? ` — “${alt}”` : ""}</span>
    </span>
  );
}
function EntryName({ typeUid, id }: { typeUid: string; id: string }) {
  const { data: types } = useContentTypes();
  const { data } = useEntry(typeUid, id);
  const type = types?.find((t) => t.uid === typeUid);
  return <span className="chip">{data && type ? entryLabel(type.definition, data.effectiveValues, id) : id.slice(0, 8)}</span>;
}
function NodeName({ taxonomy, id }: { taxonomy: string; id: string }) {
  const { data: nodes } = useTaxonomyTree(taxonomy);
  return <span className="chip">{nodes?.find((n) => n.id === id)?.name ?? id.slice(0, 8)}</span>;
}
/** Things that are pointed at — the whole list on both sides, what left or joined marked */
function ListChange({ was, now, item }: { was: unknown; now: unknown; item(v: unknown): ReactNode }) {
  const list = (v: unknown) => (Array.isArray(v) ? v : v === null || v === undefined || v === "" ? [] : [v]);
  const side = (of: unknown[], other: unknown[]) =>
    of.length ? (
      <span className="source-items">
        {of.map((v, i) => <span key={i} className={other.some((o) => sameValue(o, v)) ? undefined : "source-differs"}>{item(v)}</span>)}
      </span>
    ) : <Empty />;
  return <Sides was={side(list(was), list(now))} now={side(list(now), list(was))} />;
}

const plainText = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v, null, 2) : String(v));

function BlocksChange({ field, was, now, components }: { field: FieldDef; was: unknown; now: unknown; components: ComponentDef[] }) {
  const { changes, same, reordered } = compareBlocks(was, now);
  const single = field.type === FieldType.Component && !Array.isArray(was) && !Array.isArray(now);
  return (
    <div className="source-blocks">
      {changes.map((c, i) => {
        const block = (c.now ?? c.was)!;
        const def = components.find((x) => x.uid === (field.type === FieldType.DynamicZone ? block.__component : field.component));
        const inner = def?.definition.fields ?? [];
        const parts = inner.filter((f) => !sameValue(c.was?.[f.name], c.now?.[f.name]));
        return (
          <div key={i} className={`source-block ${c.kind}`}>
            {!single && (
              <div className="source-block-head">
                <strong>{def?.name ?? String(block.__component ?? "Item")} {c.at}</strong>
                <span className={`source-kind ${c.kind}`}>{c.kind}</span>
              </div>
            )}
            <OneSide.Provider value={c.kind === "added" && !single ? "now" : c.kind === "removed" && !single ? "was" : null}>
            {parts.map((f) => (
              <div key={f.name} className="source-inner">
                <span className="source-inner-label">{f.label ?? f.name}</span>
                <ValueChange field={f} was={c.was?.[f.name] ?? null} now={c.now?.[f.name] ?? null} components={components} />
              </div>
            ))}
            </OneSide.Provider>
          </div>
        );
      })}
      {reordered && <p className="source-note">{changes.length ? "The order changed too." : "Only the order changed."}</p>}
      {!single && same > 0 && changes.length > 0 && <p className="source-note">{same} unchanged</p>}
    </div>
  );
}

/** One field, before and now, in the way its kind is read */
export function ValueChange({ field, was, now, components }: { field: FieldDef; was: unknown; now: unknown; components: ComponentDef[] }) {
  switch (field.type) {
    case FieldType.Richtext:
      return <TextChange was={richtextLines(was)} now={richtextLines(now)} />;
    case FieldType.Media:
      return <ListChange was={was} now={now} item={(v) => { const m = typeof v === "string" ? { id: v } : (v as { id: string; alt?: string | null }); return <AssetName id={m.id} alt={m.alt} />; }} />;
    case FieldType.Relation:
      return <ListChange was={was} now={now} item={(v) => <EntryName typeUid={field.target as string} id={String(v)} />} />;
    case FieldType.Taxonomy:
      return <ListChange was={was} now={now} item={(v) => <NodeName taxonomy={field.taxonomy as string} id={String(v)} />} />;
    case FieldType.Component:
    case FieldType.DynamicZone:
      return <BlocksChange field={field} was={was} now={now} components={components} />;
    case FieldType.Boolean:
      return <Sides was={was === true ? "On" : "Off"} now={now === true ? "On" : "Off"} />;
    default:
      return Array.isArray(was) || Array.isArray(now)
        ? <ListChange was={was} now={now} item={(v) => <span className="chip">{plainText(v)}</span>} />
        : <TextChange was={plainText(was)} now={plainText(now)} />;
  }
}

// ── The box under a field ───────────────────────────────────

export interface SourceBoxProps {
  change: SourceChange;
  field: FieldDef;
  /** this version's own value, edits included — what did not change in the source is kept from it */
  mine: unknown;
  /** name of the default language */
  language: string;
  /** the field has an edit that is not saved yet */
  pending: boolean;
  /** the entry is published: an edit answers the notice when it is re-published */
  live: boolean;
  onUse(value: unknown): void;
  /** absent when the field holds nothing AI translation writes. Resolves with a remark, if there is one */
  onTranslate?(): Promise<string | null>;
  onDismiss(): Promise<void>;
}

export function SourceChangeBox({ change, field, mine, language, pending, live, onUse, onTranslate, onDismiss }: SourceBoxProps) {
  const { data: components } = useComponents();
  const [busy, setBusy] = useState<"translate" | "dismiss" | null>(null);
  const [remark, setRemark] = useState<string | null>(null);
  const run = async (what: "translate" | "dismiss", fn: () => Promise<string | null | void>) => {
    setBusy(what);
    setRemark(null);
    try {
      setRemark((await fn()) ?? null);
    } catch (e) {
      setRemark(e instanceof ApiError && e.code === "AI_NOT_CONFIGURED" ? "AI is not configured — add a key in Settings › AI" : e instanceof ApiError ? e.message : "Request failed");
    } finally {
      setBusy(null);
    }
  };
  // a section is put together part by part — that needs to know its parts
  const needsParts = field.type === FieldType.Component || field.type === FieldType.DynamicZone;
  const source = change.hidden || (needsParts && !components) ? null : sourceValueFor(field, change.was, change.now, mine, components ?? []);
  const nothing = !!source && !source.whole && sameValue(source.value, mine);
  const use = async () => {
    if (!source) return;
    if (source.whole && !(await confirmDialog(`Replace all of '${field.label ?? field.name}' with the ${language} value?\n\nThe parts of this version do not line up with the ${language} ones, so what changed cannot be put in alone. Texts and links written for this language are replaced too.`, { confirmLabel: "Replace all" }))) return;
    onUse(source.value);
  };
  if (change.state === "edited" && !pending) {
    return (
      <div className="source-box answered" role="status">
        <IconCheck size="1.5rem" /> Edited after the {language} text changed — re-publish to finish.
      </div>
    );
  }
  return (
    <div className="source-box" role="status">
      <div className="source-box-head">
        <IconAlertTriangle size="1.6rem" />
        <strong>{language} changed</strong>
        <span>{formatDate(change.at)}{change.by ? ` · ${change.by}` : ""}</span>
      </div>
      {change.hidden ? (
        <p className="source-note">You do not have permission to read the {language} text of this field.</p>
      ) : (
        <ValueChange field={field} was={change.was} now={change.now} components={components ?? []} />
      )}
      <div className="source-box-foot">
        {pending ? (
          <span className="source-note">Edited — save{live ? ", then re-publish" : " to finish"}.</span>
        ) : (
          <>
            {onTranslate && !change.hidden && (
              <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void run("translate", onTranslate)}>
                <IconSparkles size="1.4rem" /> {busy === "translate" ? "Translating…" : "Translate with AI"}
              </button>
            )}
            {!change.hidden && (
              <button type="button" className="btn btn-sm" disabled={!!busy || nothing || !source} onClick={() => void use()}
                title={nothing ? "What changed is not in this version, or already reads the same — dismiss the notice if that is right" : source?.whole ? `Replaces everything in this field with the ${language} value` : `Puts what changed in ${language} into this field and keeps the rest — nothing is saved yet`}>
                {source?.whole ? `Replace all with ${language}` : `Use ${language} value`}
              </button>
            )}
            <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void run("dismiss", onDismiss)} title="This version needs no change">
              Dismiss
            </button>
          </>
        )}
        {remark && <span className="source-note" role="alert">{remark}</span>}
      </div>
    </div>
  );
}

export function DismissedLine({ onUndo }: { onUndo(): void }) {
  return (
    <div className="source-box answered" role="status">
      <IconCheck size="1.5rem" /> Notice dismissed.
      <button type="button" className="link-btn" onClick={onUndo}>Undo</button>
    </div>
  );
}

/** Top of the form: which fields changed, and all of them dismissed at once */
export function SourceChangesBar({ changes, labelOf, language, onJump, onDismissAll }: { changes: SourceChange[]; labelOf(c: SourceChange): string; language: string; onJump(c: SourceChange): void; onDismissAll(): void }) {
  const open = changes.filter((c) => c.state === "open");
  if (open.length === 0) return null;
  return (
    <div className="schema-notice removed" role="status">
      <div className="schema-notice-head">
        <IconAlertTriangle size="1.7rem" />
        <div>
          <strong>{open.length === 1 ? "A field" : `${open.length} fields`} changed in {language}</strong>
          <span>This version still has its own text. Update {open.length === 1 ? "it" : "them"} below and re-publish, or dismiss what needs no change.</span>
        </div>
        <button type="button" className="btn btn-sm" style={{ marginLeft: "auto" }} onClick={onDismissAll}>Dismiss all</button>
      </div>
      <div className="chip-row">
        {open.map((c) => (
          <button key={c.field} type="button" className="chip chip-sm schema-notice-jump" onClick={() => onJump(c)}>{labelOf(c)}</button>
        ))}
      </div>
    </div>
  );
}

// ── What the buttons do ─────────────────────────────────────

/** AI translation of one field from the published source — the result comes back unsaved */
export async function translateField(typeUid: string, detail: EntryDetail, field: string, paths: string[]): Promise<{ value: unknown; remark: string | null }> {
  const seoKey = field.startsWith(SEO) ? field.slice(SEO.length) : null;
  const out = await api<{ entry: EntryDetail["entry"]; issues?: string[] }>("/api/ai/translate", {
    method: "POST",
    body: {
      typeUid, sourceEntryId: detail.sourceChanges!.entryId, targetLocale: detail.entry.locale,
      mode: "update", dryRun: true, published: true, fields: seoKey ? [`seo.${seoKey}`] : paths, includeSeo: !!seoKey,
    },
  });
  const value = seoKey ? (out.entry.seo as Record<string, unknown> | null | undefined)?.[seoKey] : out.entry.values[field];
  const before = seoKey ? (detail.entry.seo as Record<string, unknown> | null | undefined)?.[seoKey] : detail.entry.values[field];
  if (sameValue(value, before)) return { value: undefined, remark: "The translation comes out the same as the text here — dismiss the notice if it is right." };
  return { value, remark: out.issues?.length ? out.issues.join(" · ") : null };
}

/** Paths AI translation takes for a field; empty = nothing in it to translate */
export const translatablePaths = (field: FieldDef, components: ComponentDef[] | undefined): string[] =>
  buildFieldRows({ fields: [field] } as Parameters<typeof buildFieldRows>[0], components).map((r) => r.key);

export const dismissChanges = (typeUid: string, id: string, fields?: string[], undo?: boolean) =>
  api(`/api/content/${typeUid}/${id}/source-changes/dismiss`, { method: "POST", body: { ...(fields ? { fields } : {}), ...(undo ? { undo: true } : {}) } });
