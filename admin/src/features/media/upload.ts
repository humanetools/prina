/** Three-step upload flow (T4.1): request (presign) → PUT → confirm */
import { api } from "../../api/client";
import type { Asset, UploadTicket } from "../../api/types";

/** Steps 1 and 2: the file is in storage, but not an asset of its own yet */
async function sendFile(file: File, folder: string): Promise<string> {
  const ticket = await api<UploadTicket>("/api/assets/uploads", {
    method: "POST",
    body: { filename: file.name, mime: file.type || "application/octet-stream", size: file.size, folder },
  });

  const res = await fetch(ticket.upload.url, {
    method: ticket.upload.method,
    headers: ticket.upload.headers,
    body: file,
    credentials: "same-origin",
  }).catch(() => { throw new Error("The connection was cut while the file was being sent — nothing was changed. Try again."); });
  if (!res.ok) throw new Error(`Upload failed (${res.status})`);

  return ticket.asset.id;
}

export async function uploadFile(file: File, folder: string): Promise<Asset> {
  return api<Asset>(`/api/assets/${await sendFile(file, folder)}/confirm`, { method: "POST" });
}

/** The file takes the place of the one behind `asset`: same id and address, every use shows the new file (88-IMPL) */
export async function replaceFile(asset: Pick<Asset, "id" | "folder">, file: File): Promise<Asset> {
  return api<Asset>(`/api/assets/${asset.id}/replace`, { method: "POST", body: { uploadId: await sendFile(file, asset.folder) } });
}

/** What the file picker offers for a replacement — the server has the last word */
export function acceptFor(mime: string): string {
  const family = mime.split("/")[0]!;
  return ["image", "video", "audio"].includes(family) ? `${family}/*` : mime;
}
