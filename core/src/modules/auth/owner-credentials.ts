/**
 * The owner sets their own sign-in ID and password (61-IMPL).
 *
 * A hosted install is created by a control plane: the first account exists, but with a random password
 * nobody was told — the owner arrives through a one-time sign-in link the control plane signs. While
 * `instance_settings.owner_credentials.pending` is set, the admin shows a "Set your ID and password"
 * screen first; choosing them clears the mark. From then on the owner can also sign in at the install's
 * own address, and pass the sign-in step of an MCP connection.
 *
 * The mark is raised in two places only: when setup completes with `ownerSetsCredentials`, and by a
 * one-time link carrying `intent: "credentials"` (an existing install, or a forgotten password).
 * No current password is asked: nobody knows it, and the session was vouched for by the link.
 */
import { and, asc, eq, ne } from "drizzle-orm";
import { instanceSettings, sessions, users } from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";
import { ConflictError, ForbiddenError } from "../../lib/errors.js";
import { hashPassword } from "./passwords.js";

const KEY = "owner_credentials";

export async function ownerCredentialsPending(db: Db): Promise<boolean> {
  const [row] = await db.select({ value: instanceSettings.value }).from(instanceSettings).where(eq(instanceSettings.key, KEY)).limit(1);
  return (row?.value as { pending?: unknown } | undefined)?.pending === true;
}

export async function setOwnerCredentialsPending(db: Db, pending: boolean): Promise<void> {
  const value = { pending };
  await db.insert(instanceSettings).values({ key: KEY, value }).onConflictDoUpdate({ target: instanceSettings.key, set: { value, updatedAt: new Date() } });
}

/** The account the install was set up with — the one a control plane's sign-in link is for */
export async function instanceOwner(db: Db) {
  const [owner] = await db.select().from(users).where(and(eq(users.isInstanceAdmin, true), eq(users.isActive, true))).orderBy(asc(users.createdAt)).limit(1);
  return owner ?? null;
}

/** Whether the admin should ask this user for an ID and password before anything else */
export async function credentialsPendingFor(db: Db, user: { isInstanceAdmin: boolean }): Promise<boolean> {
  return user.isInstanceAdmin && (await ownerCredentialsPending(db));
}

/**
 * Set the owner's ID and password and clear the mark. Other sessions of the account are dropped —
 * the caller reissues one for the current device.
 */
export async function setOwnerCredentials(db: Db, user: { id: string; isInstanceAdmin: boolean }, input: { username: string; password: string }): Promise<{ id: string; username: string }> {
  if (!(await credentialsPendingFor(db, user))) {
    throw new ForbiddenError("There is nothing to set — change your ID or password under My account");
  }
  const [taken] = await db.select({ id: users.id }).from(users).where(and(eq(users.username, input.username), ne(users.id, user.id))).limit(1);
  if (taken) throw new ConflictError("That username is already taken");
  await db
    .update(users)
    .set({ username: input.username, passwordHash: await hashPassword(input.password), mustChangePassword: false, updatedAt: new Date() })
    .where(eq(users.id, user.id));
  await db.delete(sessions).where(eq(sessions.userId, user.id));
  await setOwnerCredentialsPending(db, false);
  return { id: user.id, username: input.username };
}
