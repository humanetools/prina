/**
 * MCP session registry (65-IMPL-multi-instance-safety).
 *
 * Sessions live in this process's memory. A client that never sends DELETE (most HTTP clients) used to
 * leave its session behind until the next restart, so memory grew with every connection. Here a session
 * that has been idle for a while is closed, and the number of sessions is capped per token and overall.
 * A client that comes back with a closed session id gets 404 and starts a new one — the same path as
 * after a restart.
 */
export interface SessionLimits {
  /** A session with no request for this long and no open stream is closed */
  idleMs: number;
  /** Sessions one token may hold — beyond it the one idle the longest is closed */
  maxPerToken: number;
  /** Sessions overall */
  maxTotal: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = { idleMs: 60 * 60_000, maxPerToken: 50, maxTotal: 1000 };

interface Entry<T> {
  value: T;
  tokenId: string;
  lastSeenAt: number;
  /** Requests and streams in flight — a session that is being used is never idle */
  open: number;
}

export class SessionStore<T> {
  private entries = new Map<string, Entry<T>>();

  constructor(
    private limits: SessionLimits,
    /** Closes what the session holds. Called once per session the store drops on its own. */
    private onDrop: (value: T, id: string) => void,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  values(): T[] {
    return [...this.entries.values()].map((e) => e.value);
  }

  add(id: string, tokenId: string, value: T, now = Date.now()): void {
    this.entries.set(id, { value, tokenId, lastSeenAt: now, open: 0 });
    this.enforceCaps(id);
  }

  /** The session, when it exists and belongs to this token. Counts as activity. */
  use(id: string, tokenId: string, now = Date.now()): T | undefined {
    const entry = this.entries.get(id);
    if (!entry || entry.tokenId !== tokenId) return undefined;
    // past the limit but not swept yet — closed all the same, so expiry does not depend on the sweep's timing
    if (entry.open === 0 && now - entry.lastSeenAt > this.limits.idleMs) {
      this.drop(id);
      return undefined;
    }
    entry.lastSeenAt = now;
    return entry.value;
  }

  /** A request or stream on the session began; call the returned function when it ends */
  hold(id: string): () => void {
    const entry = this.entries.get(id);
    if (!entry) return () => {};
    entry.open += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.open = Math.max(0, entry.open - 1);
      entry.lastSeenAt = Date.now();
    };
  }

  /** The session closed by itself (client DELETE, transport closed) — nothing more to close */
  forget(id: string): void {
    this.entries.delete(id);
  }

  /** Closes every session idle past the limit. Returns how many. */
  sweep(now = Date.now()): number {
    let dropped = 0;
    for (const [id, entry] of this.entries) {
      if (entry.open === 0 && now - entry.lastSeenAt > this.limits.idleMs) {
        this.drop(id);
        dropped += 1;
      }
    }
    return dropped;
  }

  private drop(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    try {
      this.onDrop(entry.value, id);
    } catch {
      /* closing is best effort */
    }
  }

  /** Idle the longest first; a session in use only when nothing else is left */
  private oldest(candidates: Array<[string, Entry<T>]>): string | undefined {
    candidates.sort((a, b) => (a[1].open > 0 ? 1 : 0) - (b[1].open > 0 ? 1 : 0) || a[1].lastSeenAt - b[1].lastSeenAt);
    return candidates[0]?.[0];
  }

  private enforceCaps(justAdded: string): void {
    const tokenId = this.entries.get(justAdded)?.tokenId;
    const others = () => [...this.entries].filter(([id]) => id !== justAdded);
    while (others().filter(([, e]) => e.tokenId === tokenId).length >= this.limits.maxPerToken) {
      const victim = this.oldest(others().filter(([, e]) => e.tokenId === tokenId));
      if (!victim) break;
      this.drop(victim);
    }
    while (this.entries.size > this.limits.maxTotal) {
      const victim = this.oldest(others());
      if (!victim) break;
      this.drop(victim);
    }
  }
}
