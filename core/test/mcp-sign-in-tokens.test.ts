/**
 * Tokens MCP clients get by signing in (67-IMPL): told apart from the ones people issue, listed with who
 * signed the client in, and closed when left unused — tokens a person issued are never touched.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { DefaultRole, McpPlane } from "@prina/shared";
import { mcpTokens } from "../src/db/schema/index.js";
import { createAuthCode, exchangeCode, registerClient } from "../src/modules/mcp/oauth.js";
import { mcpTokenCreate, mcpTokenList, verifyMcpToken } from "../src/modules/mcp/tokens.js";
import { isSignInToken, signInClientLabel, sweepSignInTokens } from "../src/modules/mcp/sign-in-tokens.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const b64url = (b: Buffer) => b.toString("base64url");
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

/** One MCP client signing in — what the consent screen and the token endpoint do */
async function signIn(clientName: string): Promise<{ token: string; id: string; name: string }> {
  const registered = await registerClient(t.db, { client_name: clientName, redirect_uris: ["https://client.example/cb"] });
  if ("error" in registered) throw new Error(String(registered.error_description));
  const client = { client_id: String(registered.client_id) };
  const verifier = b64url(randomBytes(32));
  const code = await createAuthCode(t.db, {
    clientId: client.client_id,
    redirectUri: "https://client.example/cb",
    codeChallenge: b64url(createHash("sha256").update(verifier).digest()),
    userId: t.userId,
    workspaceId: t.workspaceId,
    plane: McpPlane.Management,
    roleId: t.roleId(DefaultRole.Admin),
  });
  const out = await exchangeCode(t.db, { code, clientId: client.client_id, redirectUri: "https://client.example/cb", codeVerifier: verifier });
  if ("error" in out) throw new Error(out.error_description);
  const row = (await t.db.select().from(mcpTokens).where(eq(mcpTokens.workspaceId, t.workspaceId))).find((r) => r.issuedVia === "oauth" && r.tokenHash === createHash("sha256").update(out.access_token).digest("hex"))!;
  return { token: out.access_token, id: row.id, name: row.name };
}
const setTimes = (id: string, created: Date, lastUsed: Date | null) =>
  t.db.update(mcpTokens).set({ createdAt: created, lastUsedAt: lastUsed }).where(eq(mcpTokens.id, id));
const rowOf = async (id: string) => (await t.db.select().from(mcpTokens).where(eq(mcpTokens.id, id)))[0]!;

beforeAll(async () => {
  t = await setupTestContext();
});
afterAll(async () => t.cleanup());

describe("telling sign-in tokens from issued ones", () => {
  it("a sign-in marks its token, and so does the console", async () => {
    const signed = await signIn("Claude");
    expect((await rowOf(signed.id)).issuedVia).toBe("oauth");
    expect(signed.name).toMatch(/^oauth-claude-[0-9a-f]{6}$/);
    const issued = await mcpTokenCreate.run({ name: "by-hand", plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Admin) }, t.ctx);
    expect((await rowOf(issued.record.id)).issuedVia).toBe("console");
  });

  it("reads a row from before the mark by its name, unless a person gave it scopes or grants", () => {
    expect(isSignInToken({ issuedVia: null, name: "oauth-claude-code-prina-management-3bb0e2", scopes: null, grants: null })).toBe(true);
    expect(isSignInToken({ issuedVia: null, name: "oauth-claude-3bb0e2", scopes: { content: "edit" }, grants: null })).toBe(false);
    expect(isSignInToken({ issuedVia: null, name: "casper-admin", scopes: null, grants: null })).toBe(false);
    expect(isSignInToken({ issuedVia: "console", name: "oauth-claude-3bb0e2", scopes: null, grants: null })).toBe(false);
    expect(signInClientLabel("oauth-claude-code-prina-management-3bb0e2")).toBe("claude-code-prina-management");
  });

  it("lists a sign-in token as a connection, with the client and who signed it in", async () => {
    const signed = await signIn("ChatGPT");
    const list = await mcpTokenList.run({}, t.ctx);
    const row = list.find((r) => r.id === signed.id)!;
    expect(row).toMatchObject({ issuedVia: "oauth", client: "chatgpt" });
    expect(row.createdByName).toBeTruthy();
    expect(list.find((r) => r.name === "by-hand")).toMatchObject({ issuedVia: "console", client: null });
  });
});

describe("closing sign-in tokens left unused", () => {
  it("revokes one unused for 30 days, keeps one that was used, and never touches an issued token", async () => {
    const idle = await signIn("Claude");
    const used = await signIn("Claude");
    const neverUsedOld = await signIn("Claude Code");
    const fresh = await signIn("Claude Code");
    await setTimes(idle.id, daysAgo(90), daysAgo(45));
    await setTimes(used.id, daysAgo(90), daysAgo(3));
    await setTimes(neverUsedOld.id, daysAgo(40), null);
    await setTimes(fresh.id, daysAgo(2), null);
    const byHand = await mcpTokenCreate.run({ name: "old-by-hand", plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Admin) }, t.ctx);
    await setTimes(byHand.record.id, daysAgo(400), daysAgo(300));

    const out = await sweepSignInTokens(t.db, { onlyWorkspaceId: t.workspaceId });
    expect(out.revoked).toBe(2);
    expect((await rowOf(idle.id)).revokedAt).not.toBeNull();
    expect((await rowOf(neverUsedOld.id)).revokedAt).not.toBeNull();
    expect((await rowOf(used.id)).revokedAt).toBeNull();
    expect((await rowOf(fresh.id)).revokedAt).toBeNull();
    expect((await rowOf(byHand.record.id)).revokedAt).toBeNull();

    // the closed client is turned away; the one in use still gets in
    expect(await verifyMcpToken(t.db, idle.token, McpPlane.Management)).toBeNull();
    expect(await verifyMcpToken(t.db, used.token, McpPlane.Management)).not.toBeNull();

    // why it was closed is on record
    const audit = (await t.db.execute(sql`SELECT actor_type, payload FROM audit_log WHERE action = 'mcp_token.revoke' AND resource_id = ${idle.id}`)).rows as Array<{ actor_type: string; payload: { reason: string } }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: "system", payload: { reason: "idle" } });

    // a second round finds nothing more
    expect((await sweepSignInTokens(t.db, { onlyWorkspaceId: t.workspaceId })).revoked).toBe(0);
  });

  it("classifies rows from before the mark once — by the audit record of the sign-in, or by the name", async () => {
    const viaAudit = await signIn("Cursor");
    const viaName = await signIn("Claude");
    const byHand = await mcpTokenCreate.run({ name: "legacy-by-hand", plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Admin) }, t.ctx);
    // as they looked before the column existed; one sign-in token was renamed away from the pattern but its audit record remains
    await t.db.execute(sql`UPDATE mcp_tokens SET issued_via = NULL WHERE id IN (${viaAudit.id}, ${viaName.id}, ${byHand.record.id})`);
    await t.db.execute(sql`UPDATE mcp_tokens SET name = 'renamed-connection' WHERE id = ${viaAudit.id}`);
    await t.db.execute(sql`DELETE FROM audit_log WHERE action = 'mcp_token.create' AND resource_id = ${viaName.id}`);

    const out = await sweepSignInTokens(t.db, { onlyWorkspaceId: t.workspaceId });
    expect(out.classified).toBe(3);
    expect((await rowOf(viaAudit.id)).issuedVia).toBe("oauth");
    expect((await rowOf(viaName.id)).issuedVia).toBe("oauth");
    expect((await rowOf(byHand.record.id)).issuedVia).toBe("console");
  });
});
