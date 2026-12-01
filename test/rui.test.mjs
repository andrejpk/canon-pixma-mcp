// Offline: the Remote UI client against a local HTTP server. Reads are retried; writes are sent once.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ruiGet, ruiPost, RuiReplyError, RuiUnknownOutcomeError } from "../dist/rui.js";

const XML = '<?xml version="1.0" ?><response><PAGE_PRNINFO><INKREST0>0,2,0</INKREST0></PAGE_PRNINFO></response>';

/** Runs `body` against a local server, counting requests; the server is always closed. */
async function withServer(handler, body) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await body(`127.0.0.1:${server.address().port}`, () => requests);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const stall = (_req, res) => {
  res.writeHead(200, { "Content-Type": "text/xml" });
  res.write("<?xml");
};

test("a read returns the printer's XML", async () => {
  await withServer((_req, res) => res.writeHead(200, { "Content-Type": "text/xml" }).end(XML), async (host) => {
    assert.equal(await ruiGet(host, "prninfo_data.cgi"), XML);
  });
});

test("a read that stalls after the headers times out, body included, and is retried", { timeout: 10000 }, async () => {
  await withServer(stall, async (host, requests) => {
    const started = Date.now();
    await assert.rejects(ruiGet(host, "prninfo_data.cgi", { tries: 2, timeoutMs: 300 }), /timed out after 300 ms/);
    assert.ok(Date.now() - started < 3000);
    assert.equal(requests(), 2);
  });
});

test("a non-2xx reply or a page that is not XML is an error, not an empty read", { timeout: 10000 }, async () => {
  const busy = (_req, res) => res.writeHead(503, { "Content-Type": "text/html" }).end("<html><body>Busy</body></html>");
  await withServer(busy, async (host) => {
    await assert.rejects(ruiGet(host, "prninfo_data.cgi", { tries: 1 }), (e) => e instanceof RuiReplyError && /HTTP 503/.test(e.message));
  });
  const html = (_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end("<html><body>Login</body></html>");
  await withServer(html, async (host) => {
    await assert.rejects(ruiGet(host, "prninfo_data.cgi", { tries: 1 }), (e) => e instanceof RuiReplyError && /not XML/.test(e.message));
  });
});

test("a write is sent once: a stalled reply is an unknown outcome, never repeated", { timeout: 10000 }, async () => {
  await withServer(stall, async (host, requests) => {
    await assert.rejects(ruiPost(host, "ut_deep_cln.cgi", "", { timeoutMs: 300 }), (e) => e instanceof RuiUnknownOutcomeError && /may have acted/.test(e.message));
    assert.equal(requests(), 1);
  });
  await withServer((_req, res) => res.writeHead(500).end("error"), async (host, requests) => {
    await assert.rejects(ruiPost(host, "job_cancel.cgi", ""), (e) => e instanceof RuiReplyError && /HTTP 500/.test(e.message));
    assert.equal(requests(), 1);
  });
  // A write is confirmed only by the printer's XML result: an empty body or an HTML page (login, busy)
  // with HTTP 200 is an unknown outcome, never accepted, never sent again.
  for (const [type, body] of [["text/xml", ""], ["text/html", "<html><body>Login</body></html>"], ["text/xml", "<?xml version=\"1.0\" ?><response></response>"]]) {
    await withServer((_req, res) => res.writeHead(200, { "Content-Type": type }).end(body), async (host, requests) => {
      await assert.rejects(ruiPost(host, "ut_deep_cln.cgi", ""), (e) => e instanceof RuiUnknownOutcomeError && /without its XML result/.test(e.message));
      assert.equal(requests(), 1);
    });
  }
  const ok = '<?xml version="1.0" ?><response><RESULT>RW_OK</RESULT></response>';
  await withServer((_req, res) => res.writeHead(200, { "Content-Type": "text/xml" }).end(ok), async (host, requests) => {
    assert.equal(await ruiPost(host, "ut_nozzle_check.cgi", ""), ok);
    assert.equal(requests(), 1);
  });
});

test("ink flags: a failed, non-2xx or flagless read is webUiError, not an empty list", { timeout: 10000 }, async () => {
  const { readInkWarnings } = await import("../dist/ink.js");
  const ink = [{ slot: "PBK", color: "Photo Black", percentRemaining: 80, installed: "SET", low: false }];
  await withServer((_req, res) => res.writeHead(200, { "Content-Type": "text/xml" }).end(XML), async (host) => {
    const read = await readInkWarnings(host, ink, { tries: 1, timeoutMs: 2000 });
    assert.equal(read.webUiError, null);
    assert.deepEqual(read.webUiWarnings.map((w) => [w.symbol, w.slot, w.warning]), [["BK", "PBK", "ok"]]);
  });
  const busy = (_req, res) => res.writeHead(503, { "Content-Type": "text/html" }).end("<html><body>Busy</body></html>");
  await withServer(busy, async (host) => {
    const read = await readInkWarnings(host, ink, { tries: 1, timeoutMs: 2000 });
    assert.deepEqual(read.webUiWarnings, []);
    assert.match(read.webUiError, /HTTP 503/);
  });
  const empty = (_req, res) => res.writeHead(200, { "Content-Type": "text/xml" }).end("<?xml version=\"1.0\" ?><response></response>");
  await withServer(empty, async (host) => {
    assert.match((await readInkWarnings(host, ink, { tries: 1, timeoutMs: 2000 })).webUiError, /no INKREST/);
  });
});

test("a redirect is never followed: a write is an unknown outcome, sent once; a read is an error", { timeout: 10000 }, async () => {
  let targetHits = 0;
  const handler = (req, res) => {
    if (req.url?.startsWith("/target")) {
      targetHits++;
      res.writeHead(200, { "Content-Type": "text/xml" }).end('<?xml version="1.0" ?><response><RESULT>RW_OK</RESULT></response>');
      return;
    }
    res.writeHead(307, { Location: "/target" }).end();
  };
  await withServer(handler, async (host, requests) => {
    await assert.rejects(ruiPost(host, "ut_deep_cln.cgi", ""), (e) => e instanceof RuiUnknownOutcomeError && /redirect \(HTTP 307\)/.test(e.message));
    assert.equal(requests(), 1);
    await assert.rejects(ruiGet(host, "prninfo_data.cgi", { tries: 1 }), (e) => e instanceof RuiReplyError && /redirect/.test(e.message));
    assert.equal(targetHits, 0, "the redirect target was never posted to");
  });
});
