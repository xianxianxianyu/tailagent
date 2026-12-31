import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { TailagentDaemon } from "../packages/daemon/src/index.ts";
import { extractTriggerEventFields } from "../packages/web/src/utils/format.ts";
import { parseMarkdownBlocks } from "../packages/web/src/utils/markdown.ts";

describe("Phase 2 — Regression Unit Checks (B1 MarkdownView & B6 trigger_event)", () => {
  it("terminates and parses GFM info-string fences, c# fences, nested 4-backtick fences, and streaming '# '", () => {
    // 1. GFM info string with spaces & quotes
    const tsWithTitle = '```ts title="app.ts"\nconst x = 1;\n```';
    const b1 = parseMarkdownBlocks(tsWithTitle);
    assert.deepEqual(b1, [
      { kind: "code", lang: 'ts title="app.ts"', code: "const x = 1;" },
    ]);

    // 2. Language with punctuation (c#)
    const csharp = "```c#\nConsole.WriteLine(42);\n```";
    const b2 = parseMarkdownBlocks(csharp);
    assert.deepEqual(b2, [
      { kind: "code", lang: "c#", code: "Console.WriteLine(42);" },
    ]);

    // 3. 4-backtick nested fence containing 3-backtick fence
    const nested = [
      "````markdown",
      "Example:",
      "```ts",
      "export const ok = true;",
      "```",
      "````",
    ].join("\n");
    const b3 = parseMarkdownBlocks(nested);
    assert.deepEqual(b3, [
      {
        kind: "code",
        lang: "markdown",
        code: ["Example:", "```ts", "export const ok = true;", "```"].join("\n"),
      },
    ]);

    // 4. Incomplete streaming heading '# ' and '## ' must never deadlock
    const streaming = "# \n## \nNext paragraph";
    const b4 = parseMarkdownBlocks(streaming);
    assert.equal(b4.length, 1);
    assert.deepEqual(b4[0], {
      kind: "paragraph",
      text: "# \n## \nNext paragraph",
    });

    // 5. Unclosed fence during live streaming terminates cleanly
    const unclosed = "```rust\nfn main() {}";
    const b5 = parseMarkdownBlocks(unclosed);
    assert.deepEqual(b5, [{ kind: "code", lang: "rust", code: "fn main() {}" }]);
  });

  it("unwraps nested triggerEvent payloads and returns null when empty", () => {
    assert.deepEqual(
      extractTriggerEventFields({
        triggerEvent: {
          triggerName: "Nightly CI Triage",
          triggerKind: "cron",
          dedupeKey: "ci_42",
        },
        payload: { branch: "main" },
      }),
      {
        triggerName: "Nightly CI Triage",
        triggerKind: "cron",
        dedupeKey: "ci_42",
      },
    );

    assert.deepEqual(
      extractTriggerEventFields({
        triggerName: "Manual Smoke",
        triggerKind: "manual",
      }),
      {
        triggerName: "Manual Smoke",
        triggerKind: "manual",
        dedupeKey: undefined,
      },
    );

    assert.equal(extractTriggerEventFields({}), null);
    assert.equal(
      extractTriggerEventFields({ triggerEvent: { triggerName: "   " } }),
      null,
    );
    assert.equal(extractTriggerEventFields(null), null);
  });
});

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
