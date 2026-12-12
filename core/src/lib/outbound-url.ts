/**
 * Where a request made on someone's say-so may go (70-IMPL-webhooks).
 *
 * A webhook address is typed by a person and followed by this server, so it must not be a way to reach
 * this machine, a private network or a cloud metadata address (SSRF). An install whose front end lives
 * on its own network opts in with PRINA_WEBHOOK_ALLOW_PRIVATE=true.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ValidationError } from "./errors.js";

function privateV4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  const [a, b] = [p[0] ?? 0, p[1] ?? 0];
  return (
    a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT (also private overlay networks)
    a >= 224
  );
}
function privateV6(ip: string): boolean {
  const s = ip.toLowerCase();
  if (s === "::1" || s === "::") return true;
  if (s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb")) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  return mapped ? privateV4(mapped[1]!) : false;
}
/** Anything that is not a public unicast address counts as private — including text that is not an address */
export const isPrivateAddress = (ip: string): boolean => (isIP(ip) === 4 ? privateV4(ip) : isIP(ip) === 6 ? privateV6(ip) : true);

export interface OutboundUrlOptions {
  /** What the address is, for the message ("webhook") */
  what: string;
  /** Private addresses accepted — an install's own opt-in, or a test */
  allowPrivate?: boolean;
}

/** The address parsed and checked — throws a ValidationError that says why it is refused */
export async function assertPublicUrl(raw: string, opts: OutboundUrlOptions): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(`The ${opts.what} address is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ValidationError(`A ${opts.what} address must start with https:// or http://`);
  if (url.username || url.password) throw new ValidationError(`A ${opts.what} address cannot carry a user name or password`);
  if (opts.allowPrivate) return url;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (addresses.length === 0) throw new ValidationError(`The ${opts.what} address does not resolve: ${host}`);
  if (addresses.some(isPrivateAddress)) {
    throw new ValidationError(`A ${opts.what} cannot point at this machine or a private network address`);
  }
  return url;
}
