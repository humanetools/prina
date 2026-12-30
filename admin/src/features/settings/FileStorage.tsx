/**
 * Settings › System › File storage (104-IMPL) — the storage address browsers are given, where it is not the
 * one the server uses. For instance administrators, on an install whose files are in S3-compatible storage.
 * The check is made from here: this browser is who has to reach the address.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiErrorMessage } from "../../api/client";
import type { UploadTicket } from "../../api/types";
import { useAuth } from "../../auth/AuthProvider";

interface StorageSettings {
  configurable: boolean;
  serverEndpoint: string | null;
  bucket: string | null;
  publicEndpoint: string | null;
}
interface Outcome { ok: boolean; text: string }

/** Send a small file to the address, then ask the server whether it found it in its own storage */
async function tryAddress(publicEndpoint: string): Promise<Outcome> {
  const { id, upload } = await api<{ id: string; upload: UploadTicket["upload"] }>("/api/storage-settings/check", { method: "POST", body: { publicEndpoint } });
  const host = new URL(upload.url).host;
  let status: number | null = null;
  try {
    status = (await fetch(upload.url, { method: upload.method, headers: upload.headers, body: "ok", signal: AbortSignal.timeout(15_000) })).status;
  } catch {
    /* no answer the browser may read — told apart below */
  }
  // asked in every case: it is also what removes the file
  const { arrived } = await api<{ arrived: boolean }>(`/api/storage-settings/check/${id}`, { method: "POST" });
  if (status === null) {
    return {
      ok: false,
      text: arrived
        ? `The file reached the storage, but it does not let this site read the answer. Allow ${window.location.origin} (PUT and GET) in the bucket's CORS rules.`
        : `This browser could not send a file to ${host}. Either the address does not open from this network, or the bucket's CORS rules do not allow ${window.location.origin} (PUT and GET).`,
    };
  }
  if (status >= 300) return { ok: false, text: `${host} answered, but refused the file (${status}). Check that it is the address of the same storage.` };
  if (!arrived) return { ok: false, text: `${host} took the file, but the server does not find it in its storage. The address leads somewhere else.` };
  return { ok: true, text: `Works — this browser sent a file to ${host} and the server found it.` };
}

export function FileStorage() {
  const { state: auth } = useAuth();
  const admin = auth.status === "authed" && auth.me.user.isInstanceAdmin;
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["storage-settings"], queryFn: () => api<StorageSettings>("/api/storage-settings"), enabled: admin });
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState<"save" | "check" | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const saved = data?.publicEndpoint ?? "";
  useEffect(() => setAddress(saved), [saved]);
  if (!admin || !data?.configurable) return null;

  const run = async (what: "save" | "check", work: () => Promise<Outcome>) => {
    setBusy(what);
    setOutcome(null);
    try {
      setOutcome(await work());
    } catch (e) {
      setOutcome({ ok: false, text: apiErrorMessage(e, what === "save" ? "Could not save the address" : "Could not check the address") });
    } finally {
      setBusy(null);
    }
  };
  const save = () => run("save", async () => {
    const next = await api<StorageSettings>("/api/storage-settings", { method: "PUT", body: { publicEndpoint: address } });
    qc.setQueryData(["storage-settings"], next);
    setAddress(next.publicEndpoint ?? "");
    return { ok: true, text: next.publicEndpoint ? "Saved. New uploads and downloads use this address." : "Saved. Browsers use the server's address again." };
  });

  return (
    <>
      <h3 className="section-title" style={{ marginTop: "var(--space-5)" }}>
        File storage
      </h3>
      <div className="form-fields narrow">
        <label className="field"><span>Address the server uses</span>
          <input value={data.serverEndpoint ?? "Amazon S3"} readOnly disabled /></label>
        <label className="field"><span>Address for browsers</span>
          <input placeholder="Same as the server" value={address} spellCheck={false} autoComplete="off"
            onChange={(e) => { setAddress(e.target.value); setOutcome(null); }} /></label>
        <div className="row-gap">
          <button className="btn btn-primary" disabled={busy !== null || address.trim() === saved} onClick={() => void save()}>{busy === "save" ? "Saving…" : "Save"}</button>
          <button className="btn" disabled={busy !== null} onClick={() => void run("check", () => tryAddress(address))}>{busy === "check" ? "Checking…" : "Check from this browser"}</button>
        </div>
        {outcome && <p className="widget-hint" role="status" style={{ color: outcome.ok ? "var(--published)" : "var(--danger)" }}>{outcome.text}</p>}
        <p className="widget-hint">
          Files go straight from the browser to the storage. Set this when the server reaches it at an internal address that browsers
          cannot open — for example <code>https://oss-ap-southeast-1.aliyuncs.com</code> next to an <code>-internal</code> one. It has to
          be the same storage; bucket and keys stay in the server's configuration. Leave it empty to use the server's address.
        </p>
      </div>
    </>
  );
}
