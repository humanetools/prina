/** Swap the file behind an asset (88-IMPL) — the id and address stay, so entries and pages need no change */
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { IconReplace } from "@tabler/icons-react";
import type { AssetDetail } from "../../api/types";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { formatBytes } from "../../features/media/AssetGrid";
import { acceptFor, replaceFile } from "./upload";

export function ReplaceFileButton({ asset }: { asset: AssetDetail }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const replace = async (file: File | undefined) => {
    if (input.current) input.current.value = "";
    if (!file) return;
    setError(null);
    const uses = new Set(asset.usages.map((u) => u.entryId)).size;
    const ok = await confirmDialog(
      `Replace '${asset.filename}' with '${file.name}' (${formatBytes(file.size)})?\n\n` +
        (uses > 0 ? `${uses} ${uses === 1 ? "entry uses" : "entries use"} it and will show the new file, published pages included. ` : "") +
        "The address stays the same; visitors who saw the old file may keep seeing it for up to an hour. Check that the alternative text still fits.",
      { confirmLabel: "Replace" },
    );
    if (!ok) return;
    setBusy(true);
    try {
      await replaceFile(asset, file);
      await qc.invalidateQueries({ queryKey: ["asset"] });
      await qc.invalidateQueries({ queryKey: ["assets"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "The file could not be replaced");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button className="btn btn-block" disabled={busy} onClick={() => input.current?.click()}>
        <IconReplace size="1.5rem" /> {busy ? "Replacing…" : "Replace file"}
      </button>
      <input ref={input} type="file" hidden accept={acceptFor(asset.mime)} aria-label="New file" onChange={(e) => void replace(e.target.files?.[0])} />
      {error && <div className="form-error">{error}</div>}
    </>
  );
}
