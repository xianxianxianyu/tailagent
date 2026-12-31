#!/usr/bin/env node
/**
 * Real-Machine End-to-End Verification Harness:
 *   /overnight -> isolated worktree fix + screenshot + blind review + verifier + merge_to_main parked
 *   -> /ketchup-video -> grounded fleet digest + 1280x720 H.264 MP4 -> live Web UI sign-off.
 *
 * ZERO mocked RPC clients: runs real `omp --mode rpc-ui` child processes, real `TailagentDaemon`,
 * real Chrome + ffmpeg + ffprobe, and real built `packages/web/dist`.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { TailagentDaemon } from "../packages/daemon/src/index.ts";
import { resolveMediaBinaries } from "../packages/kernel/src/index.ts";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const DEMO_REPO_DIR = process.env.TAILAGENT_E2E_DEMO_REPO || "/tmp/tailagent-e2e-demo-repo";
const HOME_DIR = process.env.TAILAGENT_E2E_HOME || "/tmp/tailagent-e2e-home";
const EVIDENCE_DIR = process.env.TAILAGENT_E2E_EVIDENCE_DIR || "/tmp/tailagent-phase3c-e2e";
const PHASE_A_TIMEOUT_MS = Number(process.env.TAILAGENT_E2E_PHASE_A_TIMEOUT_MS || 480_000);
const PHASE_B_TIMEOUT_MS = Number(process.env.TAILAGENT_E2E_PHASE_B_TIMEOUT_MS || 360_000);

function ts() {
  return new Date().toISOString().slice(11, 23);
}

function log(section, msg, extra) {
  const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : "";
  console.log(`[${ts()}] [${section}] ${msg}${suffix}`);
}

async function execCmd(cmd, args, cwd) {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function createDemoRepo(repoDir) {
  await rm(repoDir, { recursive: true, force: true });
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await mkdir(path.join(repoDir, "test"), { recursive: true });

  await writeFile(
    path.join(repoDir, "package.json"),
    JSON.stringify(
      {
        name: "mini-invoice",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node --test test/calc.test.mjs" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  await writeFile(
    path.join(repoDir, "src/calc.mjs"),
    `/**
 * Calculates an invoice breakdown from line items and an optional percentage discount.
 * Each item has \`{ name: string, unitPrice: number, qty: number }\`.
 */
export function calculateInvoiceTotal(items, discountPercent = 0) {
  let subtotal = 0;
  for (const item of items) {
    // BUG 1: naive IEEE-754 floating-point addition without cent rounding (e.g. 0.1 + 0.2 -> 0.30000000000000004)
    subtotal += item.unitPrice * item.qty;
  }

  // BUG 2: missing clamping of discountPercent to [0, 100] (negative inflates total, >100 produces negative total)
  const discountAmount = subtotal * (discountPercent / 100);
  const total = subtotal - discountAmount;

  return {
    subtotal,
    discountPercent,
    discountAmount,
    total,
  };
}
`,
    "utf8",
  );

  await writeFile(
    path.join(repoDir, "test/calc.test.mjs"),
    `import assert from "node:assert/strict";
import test from "node:test";
import { calculateInvoiceTotal } from "../src/calc.mjs";

test("rounds floating-point cent arithmetic cleanly (0.1 + 0.2 = 0.3)", () => {
  const res = calculateInvoiceTotal([
    { name: "Sticker A", unitPrice: 0.1, qty: 1 },
    { name: "Sticker B", unitPrice: 0.2, qty: 1 },
  ]);
  assert.equal(res.subtotal, 0.3);
  assert.equal(res.discountAmount, 0);
  assert.equal(res.total, 0.3);
});

test("rounds percentage discounts to exact cents", () => {
  const res = calculateInvoiceTotal(
    [
      { name: "Pro Plan", unitPrice: 19.99, qty: 3 },
      { name: "Addon", unitPrice: 4.95, qty: 1 },
    ],
    15,
  );
  assert.equal(res.subtotal, 64.92);
  assert.equal(res.discountAmount, 9.74);
  assert.equal(res.total, 55.18);
});

test("clamps negative discountPercent to 0", () => {
  const res = calculateInvoiceTotal([{ name: "Widget", unitPrice: 25, qty: 2 }], -20);
  assert.equal(res.discountPercent, 0);
  assert.equal(res.discountAmount, 0);
  assert.equal(res.total, 50);
});

test("clamps over-100% discountPercent to 100", () => {
  const res = calculateInvoiceTotal([{ name: "Widget", unitPrice: 25, qty: 2 }], 150);
  assert.equal(res.discountPercent, 100);
  assert.equal(res.discountAmount, 50);
  assert.equal(res.total, 0);
});
`,
    "utf8",
  );

  await writeFile(
    path.join(repoDir, "index.html"),
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Mini Invoice Preview</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    background: #f5f5f2;
    color: #18181b;
    padding: 40px;
  }
  .card {
    max-width: 760px;
    margin: 0 auto;
    background: #ffffff;
    border: 1px solid #e4e4e7;
    border-radius: 12px;
    padding: 32px;
    box-shadow: 0 2px 12px rgba(0, 0, 0, 0.04);
  }
  h1 { font-size: 24px; margin-bottom: 6px; }
  .subtitle { color: #71717a; font-size: 14px; margin-bottom: 24px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }
  th, td { text-align: left; padding: 12px 10px; border-bottom: 1px solid #e4e4e7; font-size: 14px; }
  th { color: #52525b; font-weight: 600; background: #fafafa; }
  .num { text-align: right; font-variant-numeric: tabular-nums; font-family: "SF Mono", Menlo, monospace; }
  .badge {
    display: inline-block;
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: #ecfdf5;
    color: #065f46;
    border: 1px solid #a7f3d0;
  }
  .summary-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  .tile { border: 1px solid #e4e4e7; border-radius: 8px; padding: 14px; background: #fafafa; }
  .tile-label { font-size: 12px; color: #71717a; margin-bottom: 6px; }
  .tile-val { font-size: 20px; font-weight: 700; font-family: "SF Mono", Menlo, monospace; }
</style>
</head>
<body>
  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <h1>Mini Invoice Calculator</h1>
      <span class="badge" id="status-badge">Live Preview</span>
    </div>
    <p class="subtitle">Deterministic cent-rounded totals with [0%, 100%] discount clamping.</p>
    <table>
      <thead>
        <tr>
          <th>Scenario</th>
          <th class="num">Subtotal</th>
          <th class="num">Discount %</th>
          <th class="num">Discount</th>
          <th class="num">Total</th>
        </tr>
      </thead>
      <tbody id="rows"></tbody>
    </table>
    <div class="summary-grid" id="tiles"></div>
  </div>
  <script type="module">
    import { calculateInvoiceTotal } from "./src/calc.mjs";

    const scenarios = [
      {
        label: "0.10 + 0.20 (Cent Rounding)",
        items: [{ name: "Sticker A", unitPrice: 0.1, qty: 1 }, { name: "Sticker B", unitPrice: 0.2, qty: 1 }],
        discount: 0,
      },
      {
        label: "Pro Plan x 3 + Addon (15% off)",
        items: [{ name: "Pro Plan", unitPrice: 19.99, qty: 3 }, { name: "Addon", unitPrice: 4.95, qty: 1 }],
        discount: 15,
      },
      {
        label: "Negative Discount (-20% -> 0%)",
        items: [{ name: "Widget", unitPrice: 25, qty: 2 }],
        discount: -20,
      },
      {
        label: "Over-100% Discount (150% -> 100%)",
        items: [{ name: "Widget", unitPrice: 25, qty: 2 }],
        discount: 150,
      },
    ];

    const rowsEl = document.getElementById("rows");
    const results = scenarios.map((s) => ({ ...s, out: calculateInvoiceTotal(s.items, s.discount) }));
    for (const r of results) {
      const tr = document.createElement("tr");
      tr.innerHTML = \`
        <td>\${r.label}</td>
        <td class="num">$\${r.out.subtotal}</td>
        <td class="num">\${r.out.discountPercent}%</td>
        <td class="num">-$\${r.out.discountAmount}</td>
        <td class="num"><strong>$\${r.out.total}</strong></td>
      \`;
      rowsEl.appendChild(tr);
    }

    const tilesEl = document.getElementById("tiles");
    const tiles = [
      { label: "0.1 + 0.2 Total", val: \`$\${results[0].out.total}\` },
      { label: "15% Discount Total", val: \`$\${results[1].out.total}\` },
      { label: "Clamped -20% / 150%", val: \`$\${results[2].out.total} / $\${results[3].out.total}\` },
    ];
    for (const t of tiles) {
      const div = document.createElement("div");
      div.className = "tile";
      div.innerHTML = \`<div class="tile-label">\${t.label}</div><div class="tile-val">\${t.val}</div>\`;
      tilesEl.appendChild(div);
    }
  </script>
</body>
</html>
`,
    "utf8",
  );

  await execCmd("git", ["init", "-b", "main"], repoDir);
  await execCmd("git", ["config", "user.name", "TailAgent E2E"], repoDir);
  await execCmd("git", ["config", "user.email", "e2e@tailagent.local"], repoDir);
  await execCmd("git", ["add", "-A"], repoDir);
  await execCmd("git", ["commit", "-m", "init: mini-invoice fixture"], repoDir);
}

async function apiJson(baseUrl, method, reqPath, body) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function waitUntil(label, fn, { timeoutMs, intervalMs = 1500, heartbeatMs = 15_000 }) {
  const t0 = Date.now();
  let lastBeat = t0;
  while (Date.now() - t0 < timeoutMs) {
    const val = await fn();
    if (val) return val;
    if (Date.now() - lastBeat >= heartbeatMs) {
      log("WAIT", `Still waiting for ${label} (${Math.round((Date.now() - t0) / 1000)}s elapsed)`);
      lastBeat = Date.now();
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function allSessionsSettled(kernel) {
  const snap = kernel.getPanelSnapshot();
  return snap.every(
    (s) => s.physicalState !== "running" && s.physicalState !== "spawning",
  );
}

async function findFilesRecursive(dir, predicate) {
  const out = [];
  async function walk(cur) {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (predicate(full, ent.name)) {
        out.push(full);
      }
    }
  }
  await walk(dir);
  return out;
}

async function readToolCallsFromJsonl(sessionDir) {
  const tools = [];
  let entries;
  try {
    entries = await readdir(sessionDir);
  } catch {
    return tools;
  }
  for (const name of entries.filter((f) => f.endsWith(".jsonl")).sort()) {
    const raw = await readFile(path.join(sessionDir, name), "utf8").catch(() => "");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "message" && obj.message?.role === "assistant" && Array.isArray(obj.message.content)) {
          for (const part of obj.message.content) {
            if (part?.type === "toolCall" && part.name) {
              tools.push({
                name: part.name,
                timestamp: obj.timestamp ?? obj.message.timestamp ?? null,
              });
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }
  return tools;
}

/**
 * Minimal Chrome DevTools Protocol client over native Node WebSocket (zero external deps).
 */
class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id) {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(`CDP ${slot.method}: ${msg.error.message}`));
          else slot.resolve(msg.result);
        }
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const h of handlers) h(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method}`));
      }, 30_000);
      this.pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  close() {
    this.ws.close();
  }
}

async function runBrowserVerification({ chromePath, baseUrl, decisionId, evidenceDir }) {
  const userDataDir = path.join(evidenceDir, ".chrome-profile");
  await rm(userDataDir, { recursive: true, force: true });
  await mkdir(userDataDir, { recursive: true });

  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let stderrBuf = "";
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Chrome failed to emit DevTools URL. stderr=${stderrBuf}`));
    }, 15_000);
    chrome.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    chrome.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (${code}). stderr=${stderrBuf}`));
    });
  });

  const debugOrigin = wsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/browser\/.*$/, "");
  const targetsRes = await fetch(`${debugOrigin}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
  assert.ok(pageTarget?.webSocketDebuggerUrl, "No page target found in headless Chrome");

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  const cdp = new CdpClient(ws);

  const consoleErrors = [];
  const pageErrors = [];
  const networkResponses = [];

  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    cdp.on("Runtime.exceptionThrown", (params) => {
      pageErrors.push(params.exceptionDetails?.text || JSON.stringify(params));
    });
    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        consoleErrors.push(
          (params.args || []).map((a) => a.value ?? a.description ?? "").join(" "),
        );
      }
    });
    cdp.on("Network.responseReceived", (params) => {
      if (params.response?.url?.includes("/api/decisions/")) {
        networkResponses.push({
          url: params.response.url,
          status: params.response.status,
        });
      }
    });

    log("PHASE_C", `Opening ${baseUrl} in headless Chrome (1440x900)`);
    await cdp.send("Page.navigate", { url: baseUrl });

    // Switch to Home Direct room in the right panel (UI opens on the first project Direct room by default).
    await waitUntil(
      "Home Direct room row rendered and clicked",
      async () => {
        return cdp.eval(`(() => {
          const rows = Array.from(document.querySelectorAll("button.room-row"));
          const homeRow = rows.find((el) => /home\\s*direct/i.test(el.textContent || ""));
          if (!homeRow) return false;
          homeRow.click();
          return true;
        })()`);
      },
      { timeoutMs: 20_000, intervalMs: 300, heartbeatMs: 5_000 },
    );

    // Wait for Home Direct room, video element, and parked DecisionCard to render.
    const uiState = await waitUntil(
      "Web UI video + DecisionCard rendered",
      async () => {
        return cdp.eval(`(() => {
          const card = document.querySelector('[data-testid="media-brief-card"]');
          const video = document.querySelector('[data-testid="media-brief-video"]');
          const decisionCard = document.querySelector('[data-testid="decision-card-${decisionId}"]');
          const approveBtn = document.querySelector('[data-testid="decision-opt-${decisionId}-Approve merge"]');
          if (!video || !decisionCard || !approveBtn) return null;
          if (video.readyState < 1 || video.videoWidth <= 0) return null;
          return {
            mediaBriefCardText: card?.textContent?.slice(0, 200) || "",
            videoSrc: video.getAttribute("src"),
            readyState: video.readyState,
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
            duration: video.duration,
            videoError: video.error ? video.error.message || video.error.code : null,
            decisionCardText: decisionCard.textContent?.slice(0, 300) || "",
            approveButtonText: approveBtn.textContent?.trim() || "",
          };
        })()`);
      },
      { timeoutMs: 45_000, intervalMs: 500, heartbeatMs: 10_000 },
    );

    log("PHASE_C", "Live UI state before approval", uiState);
    assert.ok(uiState.readyState >= 1, `Expected video readyState >= 1, got ${uiState.readyState}`);
    assert.equal(uiState.videoWidth, 1280, `Expected videoWidth 1280, got ${uiState.videoWidth}`);
    assert.equal(uiState.videoHeight, 720, `Expected videoHeight 720, got ${uiState.videoHeight}`);
    assert.equal(uiState.videoError, null, `Expected video error null, got ${uiState.videoError}`);

    // Scroll video + decision card neatly into view and capture 1440x900 screenshot.
    await cdp.eval(`(() => {
      const video = document.querySelector('[data-testid="media-brief-video"]');
      video?.scrollIntoView({ block: "center" });
    })()`);
    await new Promise((r) => setTimeout(r, 400));

    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const shotPath = path.join(evidenceDir, "01-e2e-home-morning-brief.png");
    await writeFile(shotPath, Buffer.from(shot.data, "base64"));
    log("PHASE_C", `Saved screenshot: ${shotPath}`);

    // Click "Approve merge" button in live Web UI!
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-testid="decision-opt-${decisionId}-Approve merge"]');
      btn?.scrollIntoView({ block: "center" });
      btn?.click();
    })()`);

    const resolvedState = await waitUntil(
      "DecisionCard flips to Resolved",
      async () => {
        return cdp.eval(`(() => {
          const badge = document.querySelector('[data-testid="decision-status-${decisionId}"]');
          const card = document.querySelector('[data-testid="decision-card-${decisionId}"]');
          if (!badge) return null;
          const text = badge.textContent?.trim() || "";
          if (!/Resolved/i.test(text)) return null;
          return {
            statusText: text,
            cardText: card?.textContent?.slice(0, 300) || "",
          };
        })()`);
      },
      { timeoutMs: 20_000, intervalMs: 300, heartbeatMs: 5_000 },
    );

    log("PHASE_C", "Live UI state after clicking Approve merge", {
      resolvedState,
      networkResponses,
      consoleErrors,
      pageErrors,
    });

    const afterShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const afterShotPath = path.join(evidenceDir, "02-e2e-home-after-approve.png");
    await writeFile(afterShotPath, Buffer.from(afterShot.data, "base64"));

    const resolveApiResp = networkResponses.find((r) =>
      r.url.includes(`/api/decisions/${decisionId}/resolve`),
    );
    assert.ok(resolveApiResp, "Expected POST /api/decisions/:id/resolve network call");
    assert.equal(resolveApiResp.status, 200, `Expected HTTP 200, got ${resolveApiResp.status}`);
    assert.equal(consoleErrors.length, 0, `Expected 0 console errors, got: ${consoleErrors.join("; ")}`);
    assert.equal(pageErrors.length, 0, `Expected 0 page errors, got: ${pageErrors.join("; ")}`);

    return {
      ...uiState,
      resolvedState,
      resolveApiStatus: resolveApiResp.status,
      consoleErrors,
      pageErrors,
      screenshotPath: shotPath,
      afterApproveScreenshotPath: afterShotPath,
    };
  } finally {
    cdp.close();
    chrome.kill("SIGTERM");
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const tStart = Date.now();
  const timeline = [];
  const recordEvent = (type, detail) => {
    timeline.push({ tMs: Date.now() - tStart, iso: new Date().toISOString(), type, ...detail });
  };

  log("INIT", "Preparing scratch repo, homeDir, and evidenceDir", {
    DEMO_REPO_DIR,
    HOME_DIR,
    EVIDENCE_DIR,
  });

  await createDemoRepo(DEMO_REPO_DIR);
  const { stdout: mainCommitBefore } = await execCmd("git", ["rev-parse", "HEAD"], DEMO_REPO_DIR);
  log("INIT", `mini-invoice main HEAD before E2E: ${mainCommitBefore}`);

  await rm(HOME_DIR, { recursive: true, force: true });
  await mkdir(HOME_DIR, { recursive: true });
  await rm(EVIDENCE_DIR, { recursive: true, force: true });
  await mkdir(EVIDENCE_DIR, { recursive: true });

  const binaries = await resolveMediaBinaries();
  assert.ok(binaries.chromePath, "Google Chrome must be installed");
  assert.ok(binaries.ffmpegPath, "ffmpeg must be installed");
  assert.ok(binaries.ffprobePath, "ffprobe must be installed");
  log("INIT", "Verified media binaries", binaries);

  const webDistDir = path.join(REPO_ROOT, "packages/web/dist");
  await stat(path.join(webDistDir, "index.html"));

  const daemon = new TailagentDaemon({
    host: "127.0.0.1",
    port: 0,
    homeDir: HOME_DIR,
    webDistDir,
  });

  const pendingApprovalsObserved = [];
  const unsub = daemon.kernel.eventBus.subscribe((evt) => {
    if (evt.type === "delta") return;
    if (evt.type === "room_message") {
      const e = evt.envelope;
      log(
        "EVENT:MSG",
        `room=${evt.roomId} (${evt.roomKind}) seq=${e.seq} ${e.senderKind}:${e.senderId} [${e.messageType}] hop=${e.hopCount} -> ${e.body.slice(0, 140).replace(/\n/g, " ")}`,
      );
      recordEvent("room_message", {
        roomId: evt.roomId,
        roomKind: evt.roomKind,
        seq: e.seq,
        senderKind: e.senderKind,
        senderId: e.senderId,
        messageType: e.messageType,
        hopCount: e.hopCount,
        bodyPreview: e.body.slice(0, 200),
      });
    } else if (evt.type === "session_state") {
      log(
        "EVENT:SESS",
        `${evt.workspaceSlug}/${evt.sessionId} physical=${evt.physicalState} semantic=${evt.semanticState}`,
      );
      recordEvent("session_state", {
        workspaceSlug: evt.workspaceSlug,
        sessionId: evt.sessionId,
        physicalState: evt.physicalState,
        semanticState: evt.semanticState,
      });
    } else if (evt.type === "run_updated") {
      log("EVENT:RUN", `${evt.workspaceSlug}/${evt.run.id} status=${evt.run.status} title="${evt.run.title}"`);
      recordEvent("run_updated", {
        workspaceSlug: evt.workspaceSlug,
        runId: evt.run.id,
        status: evt.run.status,
        title: evt.run.title,
      });
    } else if (evt.type === "approval_pending") {
      log("EVENT:APPROVAL_PENDING", `${evt.approval.workspaceSlug}/${evt.approval.sessionId} ${evt.approval.title}`);
      pendingApprovalsObserved.push(evt.approval);
      recordEvent("approval_pending", {
        approvalId: evt.approval.id,
        workspaceSlug: evt.approval.workspaceSlug,
        sessionId: evt.approval.sessionId,
        title: evt.approval.title,
      });
    } else if (evt.type === "decision.created" || evt.type === "decision.resolved") {
      log("EVENT:DECISION", `${evt.type} id=${evt.decision.id} kind=${evt.decision.kind} status=${evt.decision.status} title="${evt.decision.title}"`);
      recordEvent(evt.type, {
        decisionId: evt.decision.id,
        kind: evt.decision.kind,
        status: evt.decision.status,
        title: evt.decision.title,
        chosenOption: evt.decision.chosenOption,
      });
    } else if (evt.type === "plan_awaiting_confirm" || evt.type === "plan_confirmed") {
      log("EVENT:PLAN", `${evt.type} planId=${evt.plan.id} status=${evt.plan.status}`);
      recordEvent(evt.type, {
        planId: evt.plan.id,
        status: evt.plan.status,
        approvedBy: evt.plan.approvedBy,
      });
    } else if (evt.type === "trigger_fired") {
      log("EVENT:TRIGGER", `${evt.trigger.id} room=${evt.roomId} playbook=${evt.event.playbookId ?? "none"}`);
      recordEvent("trigger_fired", {
        triggerId: evt.trigger.id,
        roomId: evt.roomId,
        playbookId: evt.event.playbookId ?? null,
      });
    } else if (evt.type === "usage") {
      recordEvent("usage", {
        workspaceSlug: evt.workspaceSlug,
        sessionId: evt.sessionId,
        tokenIn: evt.tokenIn,
        tokenOut: evt.tokenOut,
        costUsd: evt.costUsd,
      });
    }
  });

  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  log("DAEMON", `Started real TailagentDaemon at ${baseUrl}`);

  try {
    const mountRes = await apiJson(baseUrl, "POST", "/api/workspaces", {
      repoPath: DEMO_REPO_DIR,
      slug: "mini-invoice",
      name: "Mini Invoice",
    });
    assert.equal(mountRes.status, 201, `Mount failed: ${JSON.stringify(mountRes.json)}`);
    log("MOUNT", "Mounted workspace mini-invoice", { slug: "mini-invoice", repoPath: DEMO_REPO_DIR });

    // =========================================================================
    // PHASE A: Sleep Trigger (/overnight)
    // =========================================================================
    const phaseAStart = Date.now();
    const overnightPrompt =
      "/overnight Fix the floating-point rounding and discount clamping bugs in mini-invoice (src/calc.mjs) so node --test passes 100%, capture a real PNG screenshot of index.html into the run artifacts, run fresh blind review and verification, and prepare for morning merge sign-off.";

    log("PHASE_A", "Posting /overnight command to room_direct_home");
    const postARes = await apiJson(baseUrl, "POST", "/api/rooms/room_direct_home/messages", {
      senderKind: "human",
      senderId: "human",
      body: overnightPrompt,
    });
    assert.equal(postARes.status, 201, `POST /overnight failed: ${JSON.stringify(postARes.json)}`);

    await waitUntil(
      "Phase A (/overnight) merge_to_main decision parked + all sessions settled",
      async () => {
        if (daemon.kernel.processPool.listPendingApprovals().length > 0) {
          const apprs = daemon.kernel.processPool.listPendingApprovals();
          throw new Error(
            `Autonomous /overnight stalled on human tool approval! Pending approvals: ${JSON.stringify(apprs.map((a) => ({ id: a.id, session: a.sessionId, title: a.title, message: a.message })))}`,
          );
        }
        const awaitingPlans = daemon.kernel.listPlans({ status: "awaiting_confirm" });
        if (awaitingPlans.length > 0) {
          throw new Error(
            `Autonomous /overnight stalled on manual plan confirmation! Plans awaiting confirm: ${JSON.stringify(awaitingPlans.map((p) => ({ id: p.id, goal: p.plan.goal })))}`,
          );
        }
        const openMergeDecisions = daemon.kernel
          .listDecisions({ status: "open" })
          .filter((d) => d.kind === "merge_to_main");
        if (openMergeDecisions.length === 0) return false;
        if (!allSessionsSettled(daemon.kernel)) return false;
        return openMergeDecisions[0];
      },
      { timeoutMs: PHASE_A_TIMEOUT_MS, intervalMs: 2000, heartbeatMs: 15_000 },
    );
    const phaseADurationMs = Date.now() - phaseAStart;
    log("PHASE_A", `Completed in ${(phaseADurationMs / 1000).toFixed(1)}s`);

    // Verify Phase A observable facts
    const { stdout: mainCommitAfterA } = await execCmd("git", ["rev-parse", "HEAD"], DEMO_REPO_DIR);
    assert.equal(
      mainCommitAfterA,
      mainCommitBefore,
      `main branch MUST remain untouched during /overnight! before=${mainCommitBefore}, after=${mainCommitAfterA}`,
    );

    const miniWs = daemon.kernel.workspaceManager.getWorkspaceBySlug("mini-invoice");
    assert.ok(miniWs, "mini-invoice workspace missing");
    const miniRuns = miniWs.db.listRuns();
    assert.ok(miniRuns.length >= 1, "Expected at least one run in mini-invoice");
    const targetRun = miniRuns.find((r) => r.worktreeId !== null) ?? miniRuns[0];
    assert.ok(targetRun.worktreeId, "Expected isolated worktree allocated for mini-invoice run");

    const wt = miniWs.db.getWorktree(targetRun.worktreeId);
    assert.ok(wt && wt.status === "active", `Expected active worktree, got ${JSON.stringify(wt)}`);
    const { stdout: wtHead } = await execCmd("git", ["rev-parse", "HEAD"], wt.path);
    assert.notEqual(wtHead, mainCommitBefore, "Worktree must have a real commit ahead of main");

    const wtTest = await execCmd("node", ["--test", "test/calc.test.mjs"], wt.path);
    log("PHASE_A", "Verified worktree node --test passes 100%", { wtBranch: wt.branch, wtHead });

    const runArtifactsDir = path.join(miniWs.workdir.layout.runsDir, targetRun.id, "artifacts");
    const pngFiles = await findFilesRecursive(runArtifactsDir, (_, name) =>
      name.toLowerCase().endsWith(".png"),
    );
    assert.ok(
      pngFiles.length >= 1,
      `Expected at least one real PNG screenshot inside ${runArtifactsDir}, found none`,
    );
    const shotStat = await stat(pngFiles[0]);
    assert.ok(shotStat.size > 1000, `PNG screenshot too small (${shotStat.size} bytes): ${pngFiles[0]}`);
    await copyFile(pngFiles[0], path.join(EVIDENCE_DIR, "00-mini-invoice-artifact.png"));

    const reviewArt = miniWs.db.listArtifacts({ runId: targetRun.id, kind: "review" }).at(-1);
    const verifyArt = miniWs.db.listArtifacts({ runId: targetRun.id, kind: "verify" }).at(-1);
    assert.ok(reviewArt, "Expected blind reviewer artifact");
    assert.ok(verifyArt, "Expected independent verifier artifact");
    const reviewJson = JSON.parse(await readFile(reviewArt.filePath, "utf8"));
    const verifyJson = JSON.parse(await readFile(verifyArt.filePath, "utf8"));
    assert.equal(reviewJson.verdict, "pass", `Expected reviewer pass, got ${JSON.stringify(reviewJson)}`);
    assert.equal(verifyJson.verdict, "pass", `Expected verifier pass, got ${JSON.stringify(verifyJson)}`);
    assert.notEqual(reviewArt.sessionId, targetRun.coderSessionId, "INV-5: reviewer != coder");
    assert.notEqual(verifyArt.sessionId, targetRun.coderSessionId, "INV-5: verifier != coder");

    const mergeDecision = daemon.kernel
      .listDecisions({ status: "open" })
      .find((d) => d.kind === "merge_to_main");
    assert.ok(mergeDecision, "Expected open merge_to_main pending_decision in SQLite");
    log("PHASE_A", "ALL Phase A assertions passed!", {
      runId: targetRun.id,
      wtBranch: wt.branch,
      wtHead,
      pngFiles,
      mergeDecisionId: mergeDecision.id,
      wtTestLines: wtTest.stdout.split("\n").slice(-6),
    });

    // =========================================================================
    // PHASE B: Morning Trigger (/ketchup-video)
    // =========================================================================
    const phaseBStart = Date.now();
    const homeDirectBeforeB = daemon.kernel.roomBus.getMessages("room_direct_home").length;
    const ketchupPrompt =
      "/ketchup-video Produce the morning subtitled video brief covering everything completed overnight across the fleet, embedding the real screenshot artifact and listing the waiting merge decision.";

    log("PHASE_B", "Posting /ketchup-video command to room_direct_home");
    const postBRes = await apiJson(baseUrl, "POST", "/api/rooms/room_direct_home/messages", {
      senderKind: "human",
      senderId: "human",
      body: ketchupPrompt,
    });
    assert.equal(postBRes.status, 201, `POST /ketchup-video failed: ${JSON.stringify(postBRes.json)}`);

    const briefEnvelope = await waitUntil(
      "Phase B (/ketchup-video) morning brief posted to room_direct_home + sessions settled",
      async () => {
        if (daemon.kernel.processPool.listPendingApprovals().length > 0) {
          const apprs = daemon.kernel.processPool.listPendingApprovals();
          throw new Error(
            `Autonomous /ketchup-video stalled on human tool approval! Pending: ${JSON.stringify(apprs.map((a) => ({ id: a.id, session: a.sessionId, title: a.title })))}`,
          );
        }
        const msgs = daemon.kernel.roomBus.getMessages("room_direct_home").slice(homeDirectBeforeB);
        const brief = msgs.find(
          (m) =>
            m.senderKind !== "human" &&
            (/\.mp4/i.test(m.body) ||
              JSON.stringify(m.structuredPayload ?? {}).includes(".mp4")),
        );
        if (!brief) return false;
        if (!allSessionsSettled(daemon.kernel)) return false;
        return brief;
      },
      { timeoutMs: PHASE_B_TIMEOUT_MS, intervalMs: 2000, heartbeatMs: 15_000 },
    );
    const phaseBDurationMs = Date.now() - phaseBStart;
    log("PHASE_B", `Completed in ${(phaseBDurationMs / 1000).toFixed(1)}s`, {
      briefMsgId: briefEnvelope.id,
    });

    const homeWs = daemon.kernel.workspaceManager.getHome();
    const mp4Files = await findFilesRecursive(homeWs.workdir.layout.runsDir, (_, name) =>
      name.toLowerCase().endsWith(".mp4"),
    );
    assert.ok(mp4Files.length >= 1, `Expected generated MP4 under ${homeWs.workdir.layout.runsDir}`);
    const mp4Path = mp4Files.sort().at(-1);
    const mp4Dir = path.dirname(mp4Path);

    const { stdout: ffprobeRaw } = await execCmd(
      binaries.ffprobePath,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration,size,format_name:stream=codec_name,pix_fmt,width,height,avg_frame_rate",
        "-of",
        "json",
        mp4Path,
      ],
      REPO_ROOT,
    );
    const ffprobeJson = JSON.parse(ffprobeRaw);
    const vStream = (ffprobeJson.streams || []).find((s) => s.width && s.height) ?? ffprobeJson.streams?.[0];
    assert.ok(vStream, `ffprobe returned no video stream: ${ffprobeRaw}`);
    assert.equal(vStream.codec_name, "h264", `Expected h264, got ${vStream.codec_name}`);
    assert.equal(vStream.pix_fmt, "yuv420p", `Expected yuv420p, got ${vStream.pix_fmt}`);
    assert.equal(Number(vStream.width), 1280, `Expected width 1280, got ${vStream.width}`);
    assert.equal(Number(vStream.height), 720, `Expected height 720, got ${vStream.height}`);
    const mp4DurationSec = Number(ffprobeJson.format?.duration ?? 0);
    assert.ok(mp4DurationSec >= 2.5, `Expected duration >= 2.5s, got ${mp4DurationSec}`);

    await copyFile(mp4Path, path.join(EVIDENCE_DIR, "ketchup.mp4"));
    const manifestPath = path.join(mp4Dir, "ketchup-manifest.json");
    let manifestJson = null;
    try {
      manifestJson = JSON.parse(await readFile(manifestPath, "utf8"));
      await copyFile(manifestPath, path.join(EVIDENCE_DIR, "ketchup-manifest.json"));
    } catch {
      // optional
    }

    const slidePngs = (await readdir(mp4Dir))
      .filter((f) => /^slide-\d+\.png$/i.test(f))
      .sort();
    for (const f of slidePngs) {
      await copyFile(path.join(mp4Dir, f), path.join(EVIDENCE_DIR, f));
    }
    log("PHASE_B", "ALL Phase B assertions passed!", {
      mp4Path,
      ffprobe: {
        codec: vStream.codec_name,
        pix_fmt: vStream.pix_fmt,
        width: vStream.width,
        height: vStream.height,
        durationSec: mp4DurationSec,
      },
      slidePngs,
    });

    // =========================================================================
    // PHASE C: Real Web UI Browser Verification & Morning Sign-Off
    // =========================================================================
    const browserMetrics = await runBrowserVerification({
      chromePath: binaries.chromePath,
      baseUrl,
      decisionId: mergeDecision.id,
      evidenceDir: EVIDENCE_DIR,
    });

    // Collect full session telemetry & tool call trace
    const panel = daemon.kernel.getPanelSnapshot();
    const sessionSummaries = [];
    for (const ws of daemon.kernel.workspaceManager.listWorkspaces()) {
      for (const s of ws.db.listSessions()) {
        const toolCalls = await readToolCallsFromJsonl(s.ompSessionPath);
        sessionSummaries.push({
          workspaceSlug: ws.workdir.slug,
          sessionId: s.id,
          role: s.role,
          layer: s.layer,
          runId: s.runId,
          semanticState: s.semanticState,
          physicalState: s.physicalState,
          tokenIn: s.tokenIn,
          tokenOut: s.tokenOut,
          costUsd: s.costUsd,
          createdAt: s.createdAt,
          lastActiveAt: s.lastActiveAt,
          toolCalls,
        });
      }
    }

    const roomsSummary = daemon.kernel.roomBus.listRooms().map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      participants: r.participants,
      messages: daemon.kernel.roomBus.getMessages(r.id).map((m) => ({
        id: m.id,
        seq: m.seq,
        senderKind: m.senderKind,
        senderId: m.senderId,
        messageType: m.messageType,
        hopCount: m.hopCount,
        body: m.body,
        structuredPayload: m.structuredPayload ?? null,
        createdAt: m.createdAt,
      })),
    }));

    const finalDecisions = daemon.kernel.listDecisions({ status: "all" });

    const trace = {
      ok: true,
      totalDurationMs: Date.now() - tStart,
      phaseADurationMs,
      phaseBDurationMs,
      mainCommitBefore,
      mainCommitAfterA,
      worktree: { id: wt.id, branch: wt.branch, path: wt.path, head: wtHead },
      targetRunId: targetRun.id,
      miniInvoicePngs: pngFiles,
      reviewJson,
      verifyJson,
      mp4Path,
      ffprobeJson,
      manifestJson,
      slidePngs,
      browserMetrics,
      pendingApprovalsObserved,
      finalDecisions,
      sessions: sessionSummaries,
      rooms: roomsSummary,
      panel,
      timeline,
    };

    const tracePath = path.join(EVIDENCE_DIR, "e2e-trace.json");
    await writeFile(tracePath, JSON.stringify(trace, null, 2), "utf8");
    log("SUCCESS", `Full E2E trace saved to ${tracePath}`);
  } finally {
    unsub();
    await daemon.stop().catch(() => {});
  }
}

main().catch((err) => {
  console.error("\n[E2E FAILED]", err?.stack || err);
  process.exitCode = 1;
});
