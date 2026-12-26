/**
 * Where a request made on someone's say-so may go (70-IMPL-webhooks).
 *
 * A webhook address is typed by a person and followed by this server, so it must not be a way to reach
 * this machine, a private network or a cloud metadata address (SSRF). An install whose front end lives
 * on its own network opts in with PRINA_WEBHOOK_ALLOW_PRIVATE=true.
 */
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { ValidationError } from "./errors.js";

/**
 * What is not a public unicast address. Checked on the address itself (BlockList compares bytes), not on
 * how it is written: "::ffff:127.0.0.1" and "::ffff:7f00:1" are the same address and both are refused —
 * a pattern over the text let the second form through (security review, 2026-12-14).
 */
const nonPublic = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(net, bits, "ipv4");
/** IPv6 that is global unicast (2000::/3) … */
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
/** … except the parts of it that are not: protocol assignments incl. Teredo, documentation, 6to4 */
const specialV6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16]] as const) specialV6.addSubnet(net, bits, "ipv6");
/** An IPv4 address written as IPv6 (::ffff:a.b.c.d in any spelling) — judged as that IPv4 address */
const mappedV4 = new BlockList();
mappedV4.addSubnet("::ffff:0:0", 96, "ipv6");

/** Anything that is not a public unicast address counts as private — including text that is not an address */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return nonPublic.check(ip, "ipv4");
  if (family !== 6) return true;
  // BlockList reads an IPv4-mapped address against the IPv4 rules, whichever way it is spelled
  if (mappedV4.check(ip, "ipv6")) return nonPublic.check(ip, "ipv6");
  return !globalV6.check(ip, "ipv6") || specialV6.check(ip, "ipv6");
}

/**
 * Name resolution for a connection that must end on a public address: the addresses the name resolves to are
 * checked here, and the connection is made to exactly those — one lookup, not a check followed by a second
 * lookup that may answer differently (DNS rebinding). Every answer must be public: a name that also resolves
 * to a private address is refused, not tried.
 */
export const makePublicOnlyLookup = (
  /** how names are resolved — injectable so a test can answer differently on each call */
  resolve: (hostname: string) => Promise<Array<{ address: string; family: number }>> = (h) => lookup(h, { all: true }),
): LookupFunction => (hostname, options, callback) => {
  const wantAll = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
  resolve(hostname)
    .then((found) => {
      if (found.length === 0 || found.some((a) => isPrivateAddress(a.address))) {
        const err = Object.assign(new Error(`${hostname} resolves to this machine or a private network address`), { code: "EPRIVATEADDRESS" });
        return (callback as (e: Error) => void)(err);
      }
      if (wantAll) return (callback as (e: null, a: typeof found) => void)(null, found);
      (callback as (e: null, address: string, family: number) => void)(null, found[0]!.address, found[0]!.family);
    })
    .catch((e: Error) => (callback as (e: Error) => void)(e));
};
export const publicOnlyLookup = makePublicOnlyLookup();

/**
 * One POST whose connection goes through `lookup`. TLS still verifies the certificate against the name in the
 * URL. Redirects are not followed and the answer's body is thrown away — the caller learns the status only.
 */
export function postOnce(
  url: URL,
  init: { headers: Record<string, string>; body: string; timeoutMs: number; lookup?: LookupFunction },
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(
      url,
      { method: "POST", headers: { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) }, ...(init.lookup ? { lookup: init.lookup } : {}) },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0 });
        req.destroy();
      },
    );
    req.setTimeout(init.timeoutMs, () => req.destroy(Object.assign(new Error("timeout"), { name: "TimeoutError" })));
    req.on("error", reject);
    req.end(init.body);
  });
}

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
