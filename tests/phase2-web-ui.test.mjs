import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { TailagentDaemon } from "../packages/daemon/src/index.ts";

describe("Phase 2 — @tailagent/web Production Bundle & tailagentd Single-Origin Serving", () => {
  let tmpHome;
  let daemon;
  let baseUrl;
  const webDistDir = path.resolve(process.cwd(), "packages/web/dist");

  before(async () => {
    await access(path.join(webDistDir, "index.html"));
    tmpHome = await mkdtemp(path.join(tmpdir(), "tailagent-p2-web-test-"));
    daemon = new TailagentDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpHome,
      webDistDir,
    });
    const started = await daemon.start();
    baseUrl = started.baseUrl;
  });

  after(async () => {
    if (daemon) {
      await daemon.stop();
    }
    if (tmpHome) {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("serves index.html, built JS/CSS assets, and SPA client routes with HTTP 200", async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /<div id="root"><\/div>/);

    const jsMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
    const cssMatch = /href="(\/assets\/[^"]+\.css)"/.exec(html);
    assert.ok(jsMatch?.[1], "Built index.html must reference a bundled JS asset");
    assert.ok(cssMatch?.[1], "Built index.html must reference a bundled CSS asset");

    const [jsRes, cssRes, spaRes] = await Promise.all([
      fetch(`${baseUrl}${jsMatch[1]}`),
      fetch(`${baseUrl}${cssMatch[1]}`),
      fetch(`${baseUrl}/rooms/direct`),
    ]);

    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);
    assert.equal(spaRes.status, 200);
    assert.match(await spaRes.text(), /<div id="root"><\/div>/);
  });

  it("exposes live panel, rooms, automations, archive search, and SSE connected event", async () => {
    const [panelRes, roomsRes, autoRes, archRes] = await Promise.all([
      fetch(`${baseUrl}/api/panel`),
      fetch(`${baseUrl}/api/rooms`),
      fetch(`${baseUrl}/api/automations`),
      fetch(`${baseUrl}/api/archive/search?q=`),
    ]);

    assert.equal(panelRes.status, 200);
    assert.equal(roomsRes.status, 200);
    assert.equal(autoRes.status, 200);
    assert.equal(archRes.status, 200);

    const panel = await panelRes.json();
    assert.ok(Array.isArray(panel.sessions));
    assert.ok(Array.isArray(panel.pendingApprovals));
    assert.ok(Array.isArray(panel.awaitingPlans));

    // Verify SSE stream emits `event: connected` immediately
    const ctrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: ctrl.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.match(chunk, /event: connected/);
    ctrl.abort();
  });
});
