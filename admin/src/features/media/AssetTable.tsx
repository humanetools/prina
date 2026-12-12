/**
 * Asset list — the Media Library's second view (66-IMPL): one row per asset, sorted by the server.
 * The sort keys are the ones `GET /api/assets?sort=` understands.
 */
import { IconFile, IconLink } from "@tabler/icons-react";
import type { Asset } from "../../api/types";
import { DataTable, type SortState } from "../../components/common/DataTable";
import { formatDate } from "../content-manager/format";
import { adminEe } from "../../ee-loader";
import { assetThumbUrl, formatBytes } from "./AssetGrid";

export const DEFAULT_ASSET_SORT: SortState = { key: "createdAt", dir: "desc" };

const kindOf = (asset: Asset) => asset.mime.split("/")[1]?.toUpperCase() ?? "FILE";

export function AssetTable({
  assets, selectedId, onSelect, sort, onSortChange, loading,
}: {
  assets: Asset[];
  selectedId?: string | null;
  onSelect(asset: Asset): void;
  sort: SortState;
  onSortChange(sort: SortState): void;
  loading?: boolean;
}) {
  return (
    <DataTable<Asset>
      rows={assets}
      rowKey={(a) => a.id}
      onRowClick={onSelect}
      rowClass={(a) => (a.id === selectedId ? "selected" : undefined)}
      sort={sort}
      onSortChange={onSortChange}
      loading={loading}
      emptyText="No assets here"
      columns={[
        {
          key: "filename",
          title: "Name",
          sortable: true,
          render: (a) => {
            const thumb = assetThumbUrl(a);
            return (
              <span className="asset-row-name" title={a.filename}>
                <span className="asset-row-thumb">
                  {thumb ? <img src={thumb} alt="" loading="lazy" /> : <IconFile size="1.8rem" />}
                </span>
                <span className="asset-row-filename">{a.filename}</span>
                {adminEe?.AssetProtectionBadge && <adminEe.AssetProtectionBadge asset={a} />}
              </span>
            );
          },
        },
        { key: "mime", title: "Type", width: "9rem", sortable: true, render: (a) => <span className="mono" title={a.mime}>{kindOf(a)}</span> },
        { key: "size", title: "Size", width: "9rem", sortable: true, render: (a) => formatBytes(a.size) },
        { key: "dimensions", title: "Dimensions", width: "11rem", render: (a) => (a.width && a.height ? `${a.width}×${a.height}` : "—") },
        {
          key: "usage",
          title: "Used in",
          width: "11rem",
          render: (a) =>
            a.usageCount === undefined ? "—" : (
              <span
                className={a.usageCount > 0 ? "chip chip-sm asset-inuse" : "chip chip-sm"}
                title={a.usageCount > 0 ? `Used in ${a.usageCount} place(s)` : "Not used — safe to delete"}
              >
                <IconLink size="1rem" /> {a.usageCount > 0 ? a.usageCount : "Unused"}
              </span>
            ),
        },
        { key: "folder", title: "Folder", width: "16rem", render: (a) => <span className="muted" title={a.folder}>{a.folder}</span> },
        { key: "createdAt", title: "Uploaded", width: "14rem", sortable: true, render: (a) => formatDate(a.createdAt) },
      ]}
    />
  );
}
