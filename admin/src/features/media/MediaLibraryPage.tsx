/** Media Library (P8, T4.4) — folder panel + grid or list (66-IMPL) + upload + asset details */
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { IconDownload, IconTrash, IconUpload } from "@tabler/icons-react";
import { api, ApiError } from "../../api/client";
import { useAsset, useAssetFolderTree, useAssets, useInvalidatingMutation } from "../../hooks/queries";
import { SectionLayout } from "../../layout/SectionLayout";
import { EmptyHero, MediaArt } from "../../components/common/EmptyHero";
import { StatusChipList } from "./MediaDetailBits";
import { AltTextInput } from "./AltTextInput";
import { ContrastBlock } from "./ContrastBlock";
import { AssetTaxonomy } from "./AssetTaxonomy";
import { AssetFolderSelect } from "./AssetFolderSelect";
import { FolderTree, isAtOrUnder } from "./FolderTree";
import { TaxonomyFilter, type TaxonomyFilterValue } from "./TaxonomyFilter";
import { AssetGrid, assetThumbUrl, formatBytes } from "./AssetGrid";
import { AssetTable, DEFAULT_ASSET_SORT } from "./AssetTable";
import type { SortState } from "../../components/common/DataTable";
import { uploadFile } from "./upload";
import { ReplaceFileButton } from "./ReplaceFileButton";
import { formatDate, displayValue } from "../content-manager/format";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { adminEe } from "../../ee-loader";

type MediaView = "grid" | "list";
const VIEW_KEY = "prina.media.view";
const PAGE_SIZE = 60;
/** The view a person last chose — a convenience kept in this browser; the page works without it */
function storedView(): MediaView {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

export function MediaLibraryPage() {
  const [folder, setFolder] = useState<string>("");
  const [taxonomy, setTaxonomy] = useState<TaxonomyFilterValue | null>(null);
  const [view, setViewState] = useState<MediaView>(storedView);
  const setView = (next: MediaView) => {
    setViewState(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* not remembered — nothing else depends on it */
    }
  };
  // the order is the server's, and both views share it: changed on the list's headers, kept when going back to the grid
  const [sort, setSort] = useState<SortState>(DEFAULT_ASSET_SORT);
  const [page, setPage] = useState(1);
  // the left panel is single-select: a folder or a taxonomy node, never both highlighted at once
  const pickFolder = (f: string) => { setFolder(f); setTaxonomy(null); setPage(1); };
  const pickTaxonomy = (next: TaxonomyFilterValue | null) => { setTaxonomy(next); if (next) setFolder(""); setPage(1); };
  // ?asset=<id> opens that asset's panel (links from Approvals and elsewhere)
  const [params, setParams] = useSearchParams();
  const [selectedId, setSelectedId] = useState<string | null>(() => params.get("asset"));
  useEffect(() => {
    const id = params.get("asset");
    if (!id) return;
    setSelectedId(id);
    params.delete("asset");
    setParams(params, { replace: true });
  }, [params, setParams]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  const { data: folderTree } = useAssetFolderTree();
  const { data, isLoading } = useAssets({
    page: String(page),
    pageSize: String(PAGE_SIZE),
    sort: `${sort.key}:${sort.dir}`,
    ...(folder ? { folder } : {}),
    ...(taxonomy ? { taxonomy: taxonomy.spec } : {}),
  });
  const pageCount = Math.max(1, Math.ceil((data?.pagination.total ?? 0) / PAGE_SIZE));
  // a page that no longer exists (the last asset on it was deleted or moved) falls back to the last one
  useEffect(() => {
    if (data && page > pageCount) setPage(pageCount);
  }, [data, page, pageCount]);
  const { data: detail } = useAsset(selectedId ?? undefined);

  const doUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of files) {
        const asset = await uploadFile(file, folder || "/");
        // uploaded while a node of a taxonomy the system keeps is picked: the file is put under it (91-IMPL)
        if (taxonomy?.managed && taxonomy.nodeId) await api(`/api/assets/${asset.id}/taxonomies`, { method: "PUT", body: { nodeIds: [taxonomy.nodeId] } });
      }
      await qc.invalidateQueries({ queryKey: ["assets"] });
      await qc.invalidateQueries({ queryKey: ["asset-folders"] });
      await qc.invalidateQueries({ queryKey: ["asset-folder-tree"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
      // (a file that was uploaded but refused its node is there all the same)
      await qc.invalidateQueries({ queryKey: ["assets"] });
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const remove = useInvalidatingMutation(
    (id: string) => api(`/api/assets/${id}`, { method: "DELETE" }),
    [["assets"], ["asset-folders"], ["asset-folder-tree"]],
  );

  const panel = (
    <>
      <FolderTree
        tree={folderTree}
        selected={taxonomy ? null : folder}
        onSelect={pickFolder}
        onRenamed={(from, to) => { if (isAtOrUnder(folder, from)) setFolder(to + folder.slice(from.length)); }}
        onDeleted={(path) => { if (isAtOrUnder(folder, path)) setFolder(""); }}
      />
      <TaxonomyFilter value={taxonomy} onChange={pickTaxonomy} />
    </>
  );

  return (
    <SectionLayout
      panelTitle="Media Library"
      panel={panel}
      rightPanel={
        detail ? (
          <aside className="right-panel">
            <section className="panel-section">
              <div className="asset-preview">
                {assetThumbUrl(detail) ? (
                  <img src={detail.renditions?.medium ?? detail.downloadUrl} alt={detail.filename} />
                ) : (
                  <span className="muted">{detail.mime}</span>
                )}
              </div>
              <div className="panel-title">{detail.filename}</div>
              <div className="muted">
                {formatBytes(detail.size)}
                {detail.width && ` · ${detail.width}×${detail.height}`} · {formatDate(detail.createdAt)}
              </div>
              <AssetFolderSelect asset={detail} tree={folderTree} />
              {Object.keys(detail.metadata).length > 0 && (
                <div className="mono" style={{ fontSize: "1.1rem", color: "var(--text-3)" }}>
                  {Object.entries(detail.metadata)
                    .filter(([k]) => k !== "analysis" && k !== "previousFile") // the Overlay contrast section; the file a replacement left
                    .slice(0, 5)
                    .map(([k, v]) => `${k}: ${String(v)}`).join(" · ")}
                </div>
              )}
            </section>

            {/* a11y (WCAG 1.1.1) — one description per asset, reused by every usage */}
            <section className="panel-section">
              <div className="panel-title">Accessibility</div>
              <AltTextInput asset={detail} />
            </section>
            {/* 52-IMPL — AI proposal for alt text and tags (EE; nothing renders on OSS) */}
            {adminEe?.AssetAiSection && <adminEe.AssetAiSection asset={detail} />}

            <AssetTaxonomy asset={detail} />

            <ContrastBlock detail={detail} />

            {/* 46-IMPL — protection policy and download history (EE; nothing renders on OSS) */}
            {adminEe?.AssetProtectionSection && <adminEe.AssetProtectionSection asset={detail} />}

            <section className="panel-section">
              <div className="panel-title">Renditions</div>
              {detail.renditions ? (
                <StatusChipList items={Object.keys(detail.renditions)} />
              ) : (
                <p className="widget-hint">imgproxy not configured — serving originals only</p>
              )}
            </section>

            <section className="panel-section">
              {/* The server sets Content-Disposition (S3 presign / local ?download=1), so this saves
                  under the original filename even though the URL is cross-origin and `download` is ignored */}
              <a className="btn btn-block" href={detail.attachmentUrl} download={detail.filename} rel="noopener">
                <IconDownload size="1.5rem" /> Download
              </a>
              <ReplaceFileButton key={detail.id} asset={detail} />
            </section>

            <section className="panel-section">
              <div className="panel-title">Used by ({detail.usages.length})</div>
              {detail.usages.length === 0 ? (
                <p className="widget-hint">Not used by any entry</p>
              ) : (
                <ul className="activity-list">
                  {detail.usages.map((u) => (
                    <li key={`${u.entryId}:${u.field}`}>
                      <Link to={`/content/${u.typeUid}/${u.entryId}`}>
                        {u.typeName} · {displayValue(Object.values(u.entryValues)[0])}
                      </Link>
                      <code className="muted">{u.field}</code>
                    </li>
                  ))}
                </ul>
              )}
              <button
                className="btn btn-danger btn-block"
                disabled={!detail.deletable}
                title={detail.deletable ? "" : "Assets in use cannot be deleted"}
                onClick={async () => {
                  if (await confirmDialog(`Delete '${detail.filename}'?`, { confirmLabel: "Delete", danger: true })) {
                    remove.mutate(detail.id, { onSuccess: () => setSelectedId(null) });
                  }
                }}
              >
                <IconTrash size="1.5rem" /> Delete
              </button>
            </section>
          </aside>
        ) : undefined
      }
    >
      <div>
        <div>
          {/* 46-IMPL G5 — expired usage rights warning (EE; nothing renders on OSS) */}
          {adminEe?.MediaLibraryBanner && <adminEe.MediaLibraryBanner onOpenAsset={setSelectedId} />}
          <div className="page-head">
            <div>
              <h1>Media Library</h1>
              <span className="muted">{data?.pagination.total ?? "…"} assets{folder && ` · ${folder}`}{taxonomy && ` · ${taxonomy.label}`}</span>
            </div>
            <div className="row-gap">
              <div className="seg" role="tablist" aria-label="View">
                <button role="tab" aria-selected={view === "grid"} className={view === "grid" ? "active" : ""} onClick={() => setView("grid")}>Grid</button>
                <button role="tab" aria-selected={view === "list"} className={view === "list" ? "active" : ""} onClick={() => setView("list")}>List</button>
              </div>
              {/* 46-IMPL G4 — leak tracing (EE; nothing renders on OSS) */}
              {adminEe?.MediaLibraryActions && <adminEe.MediaLibraryActions onOpenAsset={setSelectedId} folder={folder || undefined} />}
              <button className="btn btn-primary" disabled={uploading} onClick={() => fileInput.current?.click()}>
                <IconUpload size="1.5rem" /> {uploading ? "Uploading…" : "Upload"}
              </button>
            </div>
            <input ref={fileInput} type="file" multiple hidden onChange={(e) => void doUpload(e.target.files)} />
          </div>
          {error && <div className="form-error">{error}</div>}
          {data && data.pagination.total === 0 && !folder && !taxonomy ? (
            <EmptyHero
              art={<MediaArt />}
              title="No assets yet"
              copy="Upload images and files once, reuse them across entries — usage is tracked and renditions are generated automatically."
              actions={
                <button className="btn btn-primary" disabled={uploading} onClick={() => fileInput.current?.click()}>
                  <IconUpload size="1.5rem" /> {uploading ? "Uploading…" : "Upload files"}
                </button>
              }
            />
          ) : (
            <>
              {view === "list" ? (
                <AssetTable
                  assets={data?.items ?? []}
                  selectedId={selectedId}
                  onSelect={(a) => setSelectedId(a.id === selectedId ? null : a.id)}
                  sort={sort}
                  onSortChange={(next) => { setSort(next); setPage(1); }}
                  loading={isLoading}
                />
              ) : (
                <AssetGrid
                  assets={data?.items ?? []}
                  selectedId={selectedId}
                  onSelect={(a) => setSelectedId(a.id === selectedId ? null : a.id)}
                />
              )}
              {pageCount > 1 && (
                <div className="pagination">
                  <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Prev</button>
                  <span>{page} / {pageCount}</span>
                  <button className="btn btn-sm" disabled={page >= pageCount} onClick={() => setPage(page + 1)}>Next</button>
                </div>
              )}
            </>
          )}
        </div>

      </div>
    </SectionLayout>
  );
}
