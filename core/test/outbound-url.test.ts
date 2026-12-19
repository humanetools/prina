/**
 * Where a server-made request may go (70-IMPL webhooks; security review 2026-12-14): addresses are judged
 * by what they are, not how they are spelled, and the connection goes to the addresses that were checked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { assertPublicUrl, isPrivateAddress, makePublicOnlyLookup, postOnce } from "../src/lib/outbound-url.js";

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.1",
    "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "2001:db8::1", "2002:7f00:1::1", "2001::1", "64:ff9b::7f00:1",
    // the same loopback / private IPv4 address, written as IPv6 in every way
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:7F00:0001", "0:0:0:0:0:ffff:7f00:1", "::ffff:a00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe",
    "not-an-address", "",
  ])("%s is not public", (ip) => expect(isPrivateAddress(ip)).toBe(true));

  it.each(["8.8.8.8", "1.1.1.1", "203.0.114.1", "172.32.0.1", "2606:4700:4700::1111", "2a00:1450:4001::64", "::ffff:8.8.8.8", "::ffff:808:808"])(
    "%s is public",
    (ip) => expect(isPrivateAddress(ip)).toBe(false),
  );
});

describe("assertPublicUrl", () => {
  it("refuses a private address however it is written", async () => {
    for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:127.0.0.1]/hook", "http://169.254.169.254/latest", "http://2130706433/", "http://0x7f.1/"]) {
      await expect(assertPublicUrl(url, { what: "webhook" })).rejects.toThrow(/private network|does not resolve/);
    }
  });
});

describe("a connection that must end on a public address", () => {
  let server: http.Server;
  let port = 0;
  let hits = 0;
  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      hits += 1;
      res.statusCode = 204;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  const post = (lookup?: Parameters<typeof postOnce>[1]["lookup"]) =>
    postOnce(new URL(`http://hook.example.test:${port}/in`), { headers: { "content-type": "application/json" }, body: "{}", timeoutMs: 3000, ...(lookup ? { lookup } : {}) });

  it("the connection uses the lookup it is given (so the checked address is the one connected to)", async () => {
    hits = 0;
    const plain = makePublicOnlyLookup(async () => [{ address: "8.8.8.8", family: 4 }]);
    // sanity: a lookup that answers this machine reaches the local server — the name itself resolves nowhere
    const local: Parameters<typeof postOnce>[1]["lookup"] = (_h, o, cb) =>
      (o as { all?: boolean }).all ? (cb as never as (e: null, a: unknown) => void)(null, [{ address: "127.0.0.1", family: 4 }]) : (cb as never as (e: null, a: string, f: number) => void)(null, "127.0.0.1", 4);
    expect((await post(local)).status).toBe(204);
    expect(hits).toBe(1);
    expect(typeof plain).toBe("function");
  });

  it("a name that resolves to this machine is refused, and nothing is sent", async () => {
    hits = 0;
    await expect(post(makePublicOnlyLookup(async () => [{ address: "127.0.0.1", family: 4 }]))).rejects.toMatchObject({ code: "EPRIVATEADDRESS" });
    await expect(post(makePublicOnlyLookup(async () => [{ address: "::ffff:7f00:1", family: 6 }]))).rejects.toMatchObject({ code: "EPRIVATEADDRESS" });
    expect(hits).toBe(0);
  });

  it("rebinding: public on the first answer, private on the next — the request never goes inside", async () => {
    hits = 0;
    let n = 0;
    // the first resolution (what a separate check would have seen) is public; the one the connection makes is not
    const flipping = makePublicOnlyLookup(async () => (n++ === 0 ? [{ address: "8.8.8.8", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]));
    await new Promise<void>((resolve) => flipping("hook.example.test", { all: true } as never, () => resolve()));
    await expect(post(flipping)).rejects.toMatchObject({ code: "EPRIVATEADDRESS" });
    expect(hits).toBe(0);
  });

  it("a name with one public and one private answer is refused, not tried", async () => {
    hits = 0;
    const mixed = makePublicOnlyLookup(async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]);
    await expect(post(mixed)).rejects.toMatchObject({ code: "EPRIVATEADDRESS" });
    expect(hits).toBe(0);
  });
});
