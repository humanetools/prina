import type { FastifyReply } from "fastify";

/**
 * A signal that fires when the HTTP caller goes away before the answer is sent — a closed browser
 * tab, a cancelled fetch, a proxy that timed out. Long commands (AI translation) pass it down so the
 * provider request stops and nothing is saved for an answer nobody will receive.
 *
 * Watches the response, not the request: the request stream closes as soon as its body is read.
 */
export function clientGone(reply: FastifyReply): AbortSignal {
  const ac = new AbortController();
  const res = reply.raw;
  res.once("close", () => {
    if (!res.writableFinished) ac.abort();
  });
  return ac.signal;
}
