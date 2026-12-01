// Canon "Remote UI" backend: POST http://<printer>/rui/<name>.cgi with form data, XML reply.
// Endpoints and payloads were taken from the printer's own web UI JavaScript (fw 2.001).

export interface RuiOptions {
  /** Attempts for a read (the embedded server sometimes answers empty). Default 3. Writes always get one. */
  tries?: number;
  /** Per attempt, covering the headers and the whole body. Default 15000. */
  timeoutMs?: number;
}

/** The printer answered with a non-2xx status or a reply that is not its XML. */
export class RuiReplyError extends Error {}

/** A write whose outcome is unknown: the printer may or may not have acted on it. Never repeat it
 * without first checking the printer's state. */
export class RuiUnknownOutcomeError extends Error {}

const looksLikeXml = (text: string) => /^\s*<(\?xml|response)\b/i.test(text);

/** One POST, with its timeout armed through the body read. `headers` tells whether the printer had
 * answered (its status line and headers) before a failure. */
async function postOnce(host: string, cgi: string, body: string, timeoutMs: number) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error(`Remote UI ${cgi} timed out after ${timeoutMs} ms`)), timeoutMs);
  let headers = false;
  try {
    // Never follow a redirect: following one would send the POST again, to wherever it points.
    const res = await fetch(`http://${host}/rui/${cgi}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: ctrl.signal,
      redirect: "manual",
    });
    headers = true;
    const text = await res.text();
    return { status: res.status, ok: res.ok, contentType: res.headers.get("content-type") ?? "", text };
  } catch (e) {
    const error = ctrl.signal.aborted && ctrl.signal.reason instanceof Error ? ctrl.signal.reason : e;
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { afterHeaders: headers });
  } finally {
    clearTimeout(t);
  }
}

/** A read (GETINFO=0 and the like): idempotent, so retried on an error, a timeout or an empty reply.
 * A non-2xx status or a reply that is not XML is a RuiReplyError (retried, then thrown). */
export async function ruiRead(host: string, cgi: string, body: string, options: RuiOptions = {}): Promise<string> {
  const tries = options.tries ?? 3;
  const timeoutMs = options.timeoutMs ?? 15000;
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const reply = await postOnce(host, cgi, body, timeoutMs);
      if (reply.status >= 300 && reply.status < 400)
        throw new RuiReplyError(`Remote UI ${cgi} answered a redirect (HTTP ${reply.status}), not followed`);
      if (!reply.ok) throw new RuiReplyError(`Remote UI ${cgi} answered HTTP ${reply.status}`);
      if (!reply.text.trim()) throw new RuiReplyError(`Empty reply from ${cgi}`);
      if (!/xml/i.test(reply.contentType) && !looksLikeXml(reply.text))
        throw new RuiReplyError(`Remote UI ${cgi} answered ${reply.contentType || "no content type"}, not XML`);
      return reply.text;
    } catch (e) {
      lastErr = e;
    }
    if (i + 1 < tries) await new Promise((r) => setTimeout(r, 700));
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** A write (a setting, a cancel, a maintenance job): sent once, never retried, never redirected. It
 * returns only when the printer answers with its XML <RESULT>. A failure once the printer has answered
 * (a stalled or cut-off body, a redirect, a reply without its XML result) is a RuiUnknownOutcomeError:
 * it may have acted. */
export async function ruiPost(host: string, cgi: string, body: string, options: Pick<RuiOptions, "timeoutMs"> = {}): Promise<string> {
  let reply: Awaited<ReturnType<typeof postOnce>>;
  try {
    reply = await postOnce(host, cgi, body, options.timeoutMs ?? 15000);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if ((e as { afterHeaders?: boolean }).afterHeaders)
      throw new RuiUnknownOutcomeError(
        `Unknown outcome: the printer answered ${cgi} but its reply did not complete (${message}). ` +
          "It may have acted on it; check the printer's state before trying again.",
      );
    throw e;
  }
  if (reply.status >= 300 && reply.status < 400)
    throw new RuiUnknownOutcomeError(
      `Unknown outcome: the printer answered ${cgi} with a redirect (HTTP ${reply.status}), which was not followed. ` +
        "It may have acted on it; check the printer's state before trying again.",
    );
  if (!reply.ok) throw new RuiReplyError(`Remote UI ${cgi} answered HTTP ${reply.status}`);
  // Only the printer's own XML with its <RESULT> confirms the request was taken; anything else (an
  // HTML login or busy page, an empty body) leaves the outcome unknown.
  if (!looksLikeXml(reply.text) || !/<RESULT>[^<]*<\/RESULT>/.test(reply.text))
    throw new RuiUnknownOutcomeError(
      `Unknown outcome: the printer answered ${cgi} (HTTP ${reply.status}, ${reply.contentType || "no content type"}) ` +
        "without its XML result. It may or may not have acted on it; check the printer's state before trying again.",
    );
  return reply.text;
}

/** Read endpoint (GETINFO=0). */
export const ruiGet = (host: string, cgi: string, options?: RuiOptions) => ruiRead(host, cgi, "GETINFO=0", options);

/** Flat-XML helpers: the RUI responses are shallow and never contain attributes we need. */
export function tag(xml: string, name: string): string | undefined {
  return xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];
}

export function children(xml: string, parent: string): Record<string, string> {
  const inner = tag(xml, parent);
  const out: Record<string, string> = {};
  if (!inner) return out;
  for (const m of inner.matchAll(/<([A-Z0-9_]+)>([^<]*)<\/\1>/g)) out[m[1]] = m[2];
  return out;
}

export function result(xml: string): string | undefined {
  return tag(xml, "RESULT");
}
