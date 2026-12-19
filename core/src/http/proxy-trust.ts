/**
 * How TRUST_PROXY reads: off, every hop, or the listed proxies only. Kept apart from env.ts and client-ip.ts
 * so both can use it without importing each other.
 */
import { isIP } from "node:net";

export type ProxyTrust = false | true | string[];

const isCidrOrIp = (v: string): boolean => {
  const [ip, bits, extra] = v.split("/");
  if (!ip || extra !== undefined) return false;
  const family = isIP(ip);
  if (family === 0) return false;
  if (bits === undefined) return true;
  return /^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128);
};

/** null = not a value this setting takes */
export function parseProxyTrust(raw: string | undefined | null): ProxyTrust | null {
  const v = (raw ?? "false").trim().toLowerCase();
  if (v === "false" || v === "") return false;
  if (v === "true") return true;
  const list = v.split(",").map((x) => x.trim()).filter(Boolean);
  return list.length > 0 && list.every(isCidrOrIp) ? list : null;
}
