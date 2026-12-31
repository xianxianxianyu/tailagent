import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants as fsConstants } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertPathContainedInDir,
  resolveConfinedTargetPath,
} from "../workspace/workspace-manager.ts";

const execFileAsync = promisify(execFile);
const accessAsync = promisify(access);

export const KETCHUP_WIDTH = 1280;
export const KETCHUP_HEIGHT = 720;
export const KETCHUP_CANVAS_HEIGHT = 560;
export const KETCHUP_SUBTITLE_HEIGHT = 160;
export const KETCHUP_CROSSFADE_SEC = 0.35;
export const KETCHUP_MAX_SLIDES = 10;
export const KETCHUP_MAX_MIN_HOLD_SEC = 30;

const OUTPUT_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.mp4$/;
const SLIDE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g;
const NON_CJK_SPLIT_RE = /[\s，。！？、；：（）【】《》「」『』“”‘’—…·]+/;

export type KetchupVisualKind =
  | "summary"
  | "screenshot"
  | "before_after"
  | "architecture"
  | "decision";

const VALID_VISUAL_KINDS: Record<KetchupVisualKind, true> = {
  summary: true,
  screenshot: true,
  before_after: true,
  architecture: true,
  decision: true,
};

export interface KetchupSlideInput {
  id: string;
  headline: string;
  visualKind: KetchupVisualKind;
  imagePath?: string;
  beforeImagePath?: string;
  afterImagePath?: string;
  callouts?: string[];
  subtitle: string;
  minHoldSec?: number;
}

export interface KetchupBinaries {
  chromePath?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface RenderKetchupVideoOptions {
  runDir: string;
  runId?: string;
  allowedImageRoots: string[];
  title: string;
  slides: KetchupSlideInput[];
  outputFilename?: string;
  binaries?: KetchupBinaries;
}

export interface KetchupManifestSlide {
  id: string;
  headline: string;
  visualKind: KetchupVisualKind;
  previewUri: string | null;
  previewFilename: string | null;
  addedWords: number;
  holdSec: number;
  subtitle: string;
}

export interface KetchupManifest {
  title: string;
  videoUri: string | null;
  videoFilename: string | null;
  durationSec: number | null;
  expectedDurationSec: number;
  width: number;
  height: number;
  codec: string | null;
  slides: KetchupManifestSlide[];
  verified: boolean;
  fallback: boolean;
  fallbackReason?: string;
}

export interface KetchupProbeResult {
  codecName: string;
  width: number;
  height: number;
  durationSec: number;
  raw: Record<string, unknown>;
}

export type RenderKetchupVideoResult =
  | {
      ok: true;
      fallback: false;
      verified: true;
      videoUri: string;
      videoPath: string;
      manifestUri: string;
      manifestPath: string;
      slidePreviewUris: string[];
      slidePreviewPaths: string[];
      durationSec: number;
      expectedDurationSec: number;
      width: number;
      height: number;
      codec: string;
      slides: KetchupManifestSlide[];
      ffprobe: KetchupProbeResult;
    }
  | {
      ok: false;
      fallback: true;
      verified: false;
      fallbackReason: string;
      slidePreviewUris: string[];
      slidePreviewPaths: string[];
      manifestUri: string;
      manifestPath: string;
      expectedDurationSec: number;
      width: number;
      height: number;
      slides: KetchupManifestSlide[];
    };

function makeHttpError(message: string, statusCode: number, code: string): Error {
  const err = new Error(message);
  (err as Error & { statusCode?: number; code?: string }).statusCode = statusCode;
  (err as Error & { statusCode?: number; code?: string }).code = code;
  return err;
}

/**
 * Counts readable words in overlay text (excluding pixels inside screenshots):
 * - Every CJK / Kana / Hangul character counts as 1 word.
 * - Latin / numeric whitespace-delimited tokens count as 1 word each.
 */
export function countAddedWords(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const stripped = text.replace(CJK_CHAR_RE, " ");
  const latinTokens = stripped
    .split(NON_CJK_SPLIT_RE)
    .map((t) => t.trim())
    .filter((t) => /[a-zA-Z0-9]/.test(t));
  return cjkCount + latinTokens.length;
}

export function computeSlideTiming(slide: KetchupSlideInput): {
  addedWords: number;
  holdSec: number;
} {
  const safeCallouts = Array.isArray(slide.callouts)
    ? slide.callouts.filter((c): c is string => typeof c === "string")
    : [];
  const combined = [slide.headline, ...safeCallouts, slide.subtitle].join(" ");
  const addedWords = countAddedWords(combined);
  const minByWords = Math.ceil((addedWords / 3) * 10) / 10;
  const callerMin =
    typeof slide.minHoldSec === "number" && Number.isFinite(slide.minHoldSec) && slide.minHoldSec > 0
      ? Math.min(slide.minHoldSec, KETCHUP_MAX_MIN_HOLD_SEC)
      : 0;
  const holdSec = Math.max(2.5, minByWords, callerMin);
  return { addedWords, holdSec };
}

export function computeExpectedVideoDuration(holdSecs: number[]): number {
  if (holdSecs.length === 0) return 0;
  if (holdSecs.length === 1) return Number(holdSecs[0]!.toFixed(3));
  let cumulative = holdSecs[0]!;
  for (let i = 1; i < holdSecs.length; i++) {
    const offset = cumulative - KETCHUP_CROSSFADE_SEC;
    cumulative = offset + holdSecs[i]!;
  }
  return Number(cumulative.toFixed(3));
}

async function isExecutable(candidate: string): Promise<boolean> {
  try {
    await accessAsync(candidate, fsConstants.X_OK);
    const st = await stat(candidate);
    return st.isFile();
  } catch {
    return false;
  }
}

async function findInPath(names: string[]): Promise<string | null> {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const full = path.join(dir, name);
      if (await isExecutable(full)) return full;
    }
  }
  return null;
}

export async function resolveMediaBinaries(overrides?: KetchupBinaries): Promise<{
  chromePath: string | null;
  ffmpegPath: string | null;
  ffprobePath: string | null;
}> {
  const resolveSingle = async (
    explicit: string | undefined,
    envVar: string,
    knownPaths: string[],
    pathNames: string[],
  ): Promise<string | null> => {
    if (explicit !== undefined) {
      return explicit.trim() ? explicit.trim() : null;
    }
    const fromEnv = process.env[envVar]?.trim();
    if (fromEnv) return fromEnv;
    for (const candidate of knownPaths) {
      if (await isExecutable(candidate)) return candidate;
    }
    return findInPath(pathNames);
  };

  const [chromePath, ffmpegPath, ffprobePath] = await Promise.all([
    resolveSingle(
      overrides?.chromePath,
      "TAILAGENT_CHROME_PATH",
      [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ],
      ["google-chrome", "chromium", "chromium-browser"],
    ),
    resolveSingle(
      overrides?.ffmpegPath,
      "TAILAGENT_FFMPEG_PATH",
      ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"],
      ["ffmpeg"],
    ),
    resolveSingle(
      overrides?.ffprobePath,
      "TAILAGENT_FFPROBE_PATH",
      ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "/usr/bin/ffprobe"],
      ["ffprobe"],
    ),
  ]);

  return { chromePath, ffmpegPath, ffprobePath };
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function mimeForImageExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

async function resolveAllowedImageDataUri(
  rawPath: string,
  allowedImageRoots: string[],
  label: string,
): Promise<{ safePath: string; dataUri: string }> {
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) {
    throw makeHttpError(`Empty image path for ${label}`, 400, "INVALID_IMAGE_PATH");
  }
  if (!Array.isArray(allowedImageRoots) || allowedImageRoots.length === 0) {
    throw makeHttpError(
      `Forbidden ${label}: no allowedImageRoots configured`,
      403,
      "IMAGE_PATH_FORBIDDEN",
    );
  }

  const absTarget = path.resolve(rawPath);
  const existingRoots: string[] = [];
  for (const root of allowedImageRoots) {
    try {
      existingRoots.push(await realpath(root));
    } catch {
      // Skip non-existent workspace runs dirs.
    }
  }

  let matchedSafePath: string | null = null;
  let insideRootMissing = false;

  for (const realRoot of existingRoots) {
    try {
      matchedSafePath = await assertPathContainedInDir(realRoot, absTarget, label);
      break;
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (code === "ENOENT") {
        // Only treat as ENOENT if the lexical target is actually inside this root.
        if (absTarget === realRoot || absTarget.startsWith(realRoot + path.sep)) {
          insideRootMissing = true;
        }
      }
    }
  }

  if (!matchedSafePath) {
    if (insideRootMissing) {
      throw makeHttpError(`Image not found for ${label}: ${rawPath}`, 404, "IMAGE_NOT_FOUND");
    }
    throw makeHttpError(
      `Forbidden ${label} "${rawPath}": outside allowed workspace runs directories or symlink escape detected`,
      403,
      "IMAGE_PATH_FORBIDDEN",
    );
  }

  const st = await stat(matchedSafePath);
  if (!st.isFile()) {
    throw makeHttpError(`Image path is not a regular file: ${rawPath}`, 400, "INVALID_IMAGE_PATH");
  }

  const buf = await readFile(matchedSafePath);
  const mime = mimeForImageExt(matchedSafePath);
  return {
    safePath: matchedSafePath,
    dataUri: `data:${mime};base64,${buf.toString("base64")}`,
  };
}

interface PreparedSlide {
  input: KetchupSlideInput;
  index: number;
  addedWords: number;
  holdSec: number;
  imageDataUri?: string;
  beforeDataUri?: string;
  afterDataUri?: string;
}

const VISUAL_KIND_LABELS: Record<KetchupVisualKind, string> = {
  summary: "Executive Summary",
  screenshot: "Artifact Capture",
  before_after: "Before / After",
  architecture: "Architecture",
  decision: "Pending Decision",
};

function renderSlideHtml(deckTitle: string, slide: PreparedSlide, totalSlides: number): string {
  const numLabel = `${String(slide.index + 1).padStart(2, "0")} / ${String(totalSlides).padStart(2, "0")}`;
  const kindLabel = VISUAL_KIND_LABELS[slide.input.visualKind];
  const callouts = (slide.input.callouts ?? []).map((c) => c.trim()).filter(Boolean).slice(0, 6);

  let bodyHtml = "";

  if (slide.input.visualKind === "before_after" && (slide.beforeDataUri || slide.afterDataUri)) {
    bodyHtml = `
      <div class="ba-grid">
        <div class="img-frame">
          <div class="frame-label">Before</div>
          <div class="frame-body">
            ${slide.beforeDataUri ? `<img src="${slide.beforeDataUri}" alt="Before" />` : `<div class="img-empty">No before capture</div>`}
          </div>
        </div>
        <div class="img-frame">
          <div class="frame-label">After</div>
          <div class="frame-body">
            ${slide.afterDataUri ? `<img src="${slide.afterDataUri}" alt="After" />` : `<div class="img-empty">No after capture</div>`}
          </div>
        </div>
      </div>
      ${
        callouts.length > 0
          ? `<div class="callout-strip">${callouts.map((c) => `<div class="callout-pill">${escapeHtml(c)}</div>`).join("")}</div>`
          : ""
      }
    `;
  } else if (slide.imageDataUri) {
    bodyHtml = `
      <div class="shot-layout ${callouts.length > 0 ? "with-rail" : "full-shot"}">
        <div class="shot-stage">
          <img src="${slide.imageDataUri}" alt="${escapeHtml(slide.input.headline)}" />
        </div>
        ${
          callouts.length > 0
            ? `<div class="shot-rail">${callouts
                .map(
                  (c, idx) => `
                  <div class="callout-card">
                    <div class="callout-idx">0${idx + 1}</div>
                    <div class="callout-text">${escapeHtml(c)}</div>
                  </div>`,
                )
                .join("")}</div>`
            : ""
        }
      </div>
    `;
  } else {
    const colsClass = callouts.length <= 2 ? "cols-2" : "cols-3";
    bodyHtml = `
      <div class="cards-grid ${colsClass}">
        ${
          callouts.length > 0
            ? callouts
                .map(
                  (c, idx) => `
                  <div class="metric-card ${slide.input.visualKind === "decision" && idx === 0 ? "card-attention" : ""}">
                    <div class="card-num">0${idx + 1}</div>
                    <div class="card-copy">${escapeHtml(c)}</div>
                  </div>`,
                )
                .join("")
            : `<div class="metric-card"><div class="card-copy">${escapeHtml(slide.input.headline)}</div></div>`
        }
      </div>
    `;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(deckTitle)} - ${escapeHtml(slide.input.id)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${KETCHUP_WIDTH}px;
    height: ${KETCHUP_HEIGHT}px;
    overflow: hidden;
    background: #F9F9F7;
    color: #141413;
    font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .slide-root {
    width: ${KETCHUP_WIDTH}px;
    height: ${KETCHUP_HEIGHT}px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .visual-canvas {
    width: ${KETCHUP_WIDTH}px;
    height: ${KETCHUP_CANVAS_HEIGHT}px;
    padding: 28px 48px 20px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    overflow: hidden;
    background: #F9F9F7;
  }
  .top-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid #E6E6E1;
    padding-bottom: 12px;
    flex-shrink: 0;
  }
  .deck-title {
    font-size: 14px;
    font-weight: 600;
    color: #52524D;
    letter-spacing: 0.01em;
  }
  .meta-right {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 13px;
    color: #52524D;
  }
  .kind-tag {
    display: inline-flex;
    align-items: center;
    height: 24px;
    padding: 0 10px;
    border-radius: 4px;
    border: 1px solid #D1D1CA;
    background: #FFFFFF;
    font-size: 12px;
    font-weight: 500;
    color: #141413;
  }
  .kind-tag.is-decision {
    border-color: #F3D098;
    background: #FEF5E7;
    color: #92400E;
  }
  .slide-num {
    font-family: "SF Mono", Menlo, ui-monospace, monospace;
    font-size: 13px;
    color: #86867F;
  }
  .headline {
    font-size: 32px;
    font-weight: 600;
    line-height: 1.22;
    letter-spacing: -0.02em;
    color: #141413;
    flex-shrink: 0;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .stage {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .cards-grid {
    display: grid;
    gap: 16px;
    flex: 1;
    min-height: 0;
    align-content: start;
  }
  .cards-grid.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cards-grid.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .metric-card {
    background: #FFFFFF;
    border: 1px solid #E6E6E1;
    border-radius: 10px;
    padding: 20px 22px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 148px;
  }
  .metric-card.card-attention {
    border-color: #F3D098;
    background: #FEFBF6;
  }
  .card-num {
    font-family: "SF Mono", Menlo, ui-monospace, monospace;
    font-size: 12px;
    font-weight: 600;
    color: #86867F;
  }
  .card-copy {
    font-size: 19px;
    line-height: 1.42;
    font-weight: 500;
    color: #141413;
  }
  .shot-layout {
    flex: 1;
    min-height: 0;
    display: grid;
    gap: 20px;
  }
  .shot-layout.with-rail { grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); }
  .shot-layout.full-shot { grid-template-columns: 1fr; }
  .shot-stage {
    background: #FFFFFF;
    border: 1px solid #D1D1CA;
    border-radius: 10px;
    padding: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 0;
    overflow: hidden;
  }
  .shot-stage img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 4px;
    display: block;
  }
  .shot-rail {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-height: 0;
    overflow: hidden;
  }
  .callout-card {
    background: #FFFFFF;
    border: 1px solid #E6E6E1;
    border-radius: 8px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .callout-idx {
    font-family: "SF Mono", Menlo, ui-monospace, monospace;
    font-size: 11px;
    color: #86867F;
  }
  .callout-text {
    font-size: 16px;
    line-height: 1.38;
    font-weight: 500;
    color: #141413;
  }
  .ba-grid {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 20px;
  }
  .img-frame {
    background: #FFFFFF;
    border: 1px solid #D1D1CA;
    border-radius: 10px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-height: 0;
    overflow: hidden;
  }
  .frame-label {
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #52524D;
    flex-shrink: 0;
  }
  .frame-body {
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .frame-body img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 4px;
  }
  .img-empty {
    font-size: 14px;
    color: #86867F;
  }
  .callout-strip {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    flex-shrink: 0;
  }
  .callout-pill {
    padding: 6px 12px;
    border-radius: 6px;
    border: 1px solid #E6E6E1;
    background: #FFFFFF;
    font-size: 14px;
    color: #141413;
  }
  .subtitle-strip {
    width: ${KETCHUP_WIDTH}px;
    height: ${KETCHUP_SUBTITLE_HEIGHT}px;
    flex-shrink: 0;
    background: #0f1117;
    border-top: 1px solid #262932;
    padding: 18px 48px 96px;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    overflow: hidden;
  }
  .subtitle-text {
    color: #ffffff;
    font-size: 24px;
    font-weight: 600;
    line-height: 1.25;
    text-align: center;
    max-width: 1184px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
</style>
</head>
<body>
  <div class="slide-root">
    <main class="visual-canvas">
      <div class="top-meta">
        <div class="deck-title">${escapeHtml(deckTitle)}</div>
        <div class="meta-right">
          <span class="kind-tag ${slide.input.visualKind === "decision" ? "is-decision" : ""}">${escapeHtml(kindLabel)}</span>
          <span class="slide-num">${numLabel}</span>
        </div>
      </div>
      <h1 class="headline">${escapeHtml(slide.input.headline)}</h1>
      <div class="stage">${bodyHtml}</div>
    </main>
    <footer class="subtitle-strip">
      <div class="subtitle-text">${escapeHtml(slide.input.subtitle)}</div>
    </footer>
  </div>
</body>
</html>`;
}

async function probeMp4(ffprobePath: string, videoPath: string): Promise<KetchupProbeResult> {
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      videoPath,
    ],
    { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<Record<string, unknown>>;
  };
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  if (!videoStream) {
    throw new Error("ffprobe reported no video stream");
  }
  const codecName = String(videoStream.codec_name ?? "");
  const width = Number(videoStream.width ?? 0);
  const height = Number(videoStream.height ?? 0);
  const durationRaw = parsed.format?.duration ?? videoStream.duration;
  const durationSec = Number(durationRaw ?? Number.NaN);
  return {
    codecName,
    width,
    height,
    durationSec,
    raw: parsed as Record<string, unknown>,
  };
}

function buildFfmpegArgs(slidePngPaths: string[], holdSecs: number[], outPath: string): string[] {
  const args: string[] = ["-y"];

  if (slidePngPaths.length === 1) {
    args.push(
      "-loop",
      "1",
      "-t",
      String(holdSecs[0]!),
      "-i",
      slidePngPaths[0]!,
      "-vf",
      `scale=${KETCHUP_WIDTH}:${KETCHUP_HEIGHT}:flags=lanczos,setsar=1,fps=30,format=yuv420p`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-r",
      "30",
      outPath,
    );
    return args;
  }

  for (let i = 0; i < slidePngPaths.length; i++) {
    args.push("-loop", "1", "-t", String(holdSecs[i]!), "-i", slidePngPaths[i]!);
  }

  const filterParts: string[] = [];
  for (let i = 0; i < slidePngPaths.length; i++) {
    filterParts.push(
      `[${i}:v]scale=${KETCHUP_WIDTH}:${KETCHUP_HEIGHT}:flags=lanczos,setsar=1,fps=30,settb=1/30000,format=yuv420p[v${i}]`,
    );
  }

  let prevLabel = "v0";
  let cumulative = holdSecs[0]!;
  for (let i = 1; i < slidePngPaths.length; i++) {
    const offset = Number((cumulative - KETCHUP_CROSSFADE_SEC).toFixed(3));
    const outLabel = i === slidePngPaths.length - 1 ? "vout" : `xf${i}`;
    filterParts.push(
      `[${prevLabel}][v${i}]xfade=transition=fade:duration=${KETCHUP_CROSSFADE_SEC}:offset=${offset}[${outLabel}]`,
    );
    prevLabel = outLabel;
    cumulative = offset + holdSecs[i]!;
  }

  args.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[vout]",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    "-r",
    "30",
    outPath,
  );
  return args;
}

/**
 * Deterministic slide-to-subtitled-MP4 renderer & ffprobe verifier for `Home.media`.
 * - Enforces containment of output under `<runDir>/artifacts/` and input screenshots under `allowedImageRoots`.
 * - Renders 1280x720 landscape slides (624px visual canvas + 96px fixed bottom subtitle strip) via headless Chrome.
 * - Encodes H.264 MP4 with 0.35s crossfades via `ffmpeg` and verifies codec/dimensions/duration via `ffprobe`.
 * - Gracefully degrades to a structured fallback manifest if Chrome, `ffmpeg`, or `ffprobe` is unavailable or fails.
 */
export async function renderKetchupVideo(
  options: RenderKetchupVideoOptions,
): Promise<RenderKetchupVideoResult> {
  if (!options.runDir || !options.runDir.trim()) {
    throw makeHttpError("runDir is required", 400, "INVALID_RENDER_INPUT");
  }
  const title = typeof options.title === "string" ? options.title.trim() : "";
  if (!title) {
    throw makeHttpError("title is required and must be non-empty", 400, "INVALID_RENDER_INPUT");
  }
  if (!Array.isArray(options.slides) || options.slides.length < 1 || options.slides.length > KETCHUP_MAX_SLIDES) {
    throw makeHttpError(
      `slides must contain between 1 and ${KETCHUP_MAX_SLIDES} items`,
      400,
      "INVALID_SLIDE_COUNT",
    );
  }

  const outputFilename = (options.outputFilename ?? "ketchup.mp4").trim();
  if (
    !OUTPUT_FILENAME_RE.test(outputFilename) ||
    outputFilename.includes("..") ||
    outputFilename.includes("/") ||
    outputFilename.includes("\\")
  ) {
    throw makeHttpError(
      `Invalid outputFilename "${outputFilename}": must be a safe basename ending in .mp4`,
      400,
      "INVALID_OUTPUT_FILENAME",
    );
  }

  const resolvedRunDir = path.resolve(options.runDir);
  const runId = options.runId?.trim() || path.basename(resolvedRunDir);
  await mkdir(resolvedRunDir, { recursive: true });
  await resolveConfinedTargetPath(resolvedRunDir, "artifacts", "run artifacts directory");
  const artifactsDir = path.join(resolvedRunDir, "artifacts");
  await mkdir(artifactsDir, { recursive: true });
  const safeArtifactsDir = await assertPathContainedInDir(
    resolvedRunDir,
    artifactsDir,
    "run artifacts directory",
  );

  // Validate slides & resolve/contain every referenced image BEFORE spawning any binary.
  const preparedSlides: PreparedSlide[] = [];
  for (let i = 0; i < options.slides.length; i++) {
    const raw = options.slides[i]!;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const headline = typeof raw.headline === "string" ? raw.headline.trim() : "";
    const subtitle = typeof raw.subtitle === "string" ? raw.subtitle.trim() : "";
    if (!id || !SLIDE_ID_RE.test(id)) {
      throw makeHttpError(`Slide #${i + 1} has invalid id "${raw.id}"`, 400, "INVALID_SLIDE");
    }
    if (!headline) {
      throw makeHttpError(`Slide "${id}" requires a non-empty headline`, 400, "INVALID_SLIDE");
    }
    if (!subtitle) {
      throw makeHttpError(`Slide "${id}" requires a non-empty subtitle`, 400, "INVALID_SLIDE");
    }
    if (!Object.prototype.hasOwnProperty.call(VALID_VISUAL_KINDS, raw.visualKind)) {
      throw makeHttpError(
        `Slide "${id}" has invalid visualKind "${String(raw.visualKind)}"`,
        400,
        "INVALID_SLIDE",
      );
    }
    if (raw.callouts !== undefined) {
      if (!Array.isArray(raw.callouts)) {
        throw makeHttpError(
          `Slide "${id}" callouts must be an array of strings`,
          400,
          "INVALID_SLIDE",
        );
      }
      for (const entry of raw.callouts) {
        if (typeof entry !== "string") {
          throw makeHttpError(
            `Slide "${id}" callouts must contain only strings`,
            400,
            "INVALID_SLIDE",
          );
        }
      }
    }
    if (raw.minHoldSec !== undefined) {
      if (
        typeof raw.minHoldSec !== "number" ||
        !Number.isFinite(raw.minHoldSec) ||
        raw.minHoldSec < 0 ||
        raw.minHoldSec > KETCHUP_MAX_MIN_HOLD_SEC
      ) {
        throw makeHttpError(
          `Slide "${id}" minHoldSec must be a finite number between 0 and ${KETCHUP_MAX_MIN_HOLD_SEC}`,
          400,
          "INVALID_SLIDE",
        );
      }
    }

    let imageDataUri: string | undefined;
    let beforeDataUri: string | undefined;
    let afterDataUri: string | undefined;
    if (raw.imagePath) {
      const resolved = await resolveAllowedImageDataUri(
        raw.imagePath,
        options.allowedImageRoots,
        `slide "${id}" imagePath`,
      );
      imageDataUri = resolved.dataUri;
    }
    if (raw.beforeImagePath) {
      const resolved = await resolveAllowedImageDataUri(
        raw.beforeImagePath,
        options.allowedImageRoots,
        `slide "${id}" beforeImagePath`,
      );
      beforeDataUri = resolved.dataUri;
    }
    if (raw.afterImagePath) {
      const resolved = await resolveAllowedImageDataUri(
        raw.afterImagePath,
        options.allowedImageRoots,
        `slide "${id}" afterImagePath`,
      );
      afterDataUri = resolved.dataUri;
    }

    const timing = computeSlideTiming({ ...raw, id, headline, subtitle });
    preparedSlides.push({
      input: { ...raw, id, headline, subtitle },
      index: i,
      addedWords: timing.addedWords,
      holdSec: timing.holdSec,
      imageDataUri,
      beforeDataUri,
      afterDataUri,
    });
  }

  const expectedDurationSec = computeExpectedVideoDuration(preparedSlides.map((s) => s.holdSec));
  const uriPrefix = `tailagent://run/${runId}/artifacts`;
  const manifestFilename = "ketchup-manifest.json";
  const { resolvedTarget: manifestPath } = await resolveConfinedTargetPath(
    safeArtifactsDir,
    manifestFilename,
    "ketchup manifest",
  );
  const manifestUri = `${uriPrefix}/${manifestFilename}`;

  // Pre-validate every output target path (slide PNGs + final MP4) so leaf symlinks are rejected with 403 before any write.
  const validatedPngTargets: Array<{ filename: string; safePath: string }> = [];
  for (let i = 0; i < preparedSlides.length; i++) {
    const pngFilename = `slide-${String(i + 1).padStart(2, "0")}.png`;
    const { resolvedTarget: pngPath } = await resolveConfinedTargetPath(
      safeArtifactsDir,
      pngFilename,
      `slide screenshot "${pngFilename}"`,
    );
    validatedPngTargets.push({ filename: pngFilename, safePath: pngPath });
  }
  const { resolvedTarget: videoPath } = await resolveConfinedTargetPath(
    safeArtifactsDir,
    outputFilename,
    `video output "${outputFilename}"`,
  );

  const makeManifestSlides = (renderedCount: number): KetchupManifestSlide[] =>
    preparedSlides.map((s, idx) => {
      const filename = idx < renderedCount ? `slide-${String(idx + 1).padStart(2, "0")}.png` : null;
      return {
        id: s.input.id,
        headline: s.input.headline,
        visualKind: s.input.visualKind,
        previewUri: filename ? `${uriPrefix}/${filename}` : null,
        previewFilename: filename,
        addedWords: s.addedWords,
        holdSec: s.holdSec,
        subtitle: s.input.subtitle,
      };
    });

  const writeFallback = async (
    reason: string,
    previewPaths: string[],
    previewUris: string[],
  ): Promise<RenderKetchupVideoResult> => {
    const slides = makeManifestSlides(previewPaths.length);
    const manifest: KetchupManifest = {
      title,
      videoUri: null,
      videoFilename: null,
      durationSec: null,
      expectedDurationSec,
      width: KETCHUP_WIDTH,
      height: KETCHUP_HEIGHT,
      codec: null,
      slides,
      verified: false,
      fallback: true,
      fallbackReason: reason,
    };
    await resolveConfinedTargetPath(safeArtifactsDir, manifestFilename, "ketchup manifest");
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return {
      ok: false,
      fallback: true,
      verified: false,
      fallbackReason: reason,
      slidePreviewUris: previewUris,
      slidePreviewPaths: previewPaths,
      manifestUri,
      manifestPath,
      expectedDurationSec,
      width: KETCHUP_WIDTH,
      height: KETCHUP_HEIGHT,
      slides,
    };
  };

  const binaries = await resolveMediaBinaries(options.binaries);

  // Step 1: Render each slide HTML to PNG via headless Chrome.
  if (!binaries.chromePath || !(await isExecutable(binaries.chromePath))) {
    return writeFallback(
      `Headless Chrome binary unavailable (${binaries.chromePath ?? "not found"})`,
      [],
      [],
    );
  }

  const slidePreviewPaths: string[] = [];
  const slidePreviewUris: string[] = [];
  const tempHtmlDir = await mkdtemp(path.join(os.tmpdir(), "tailagent-ketchup-"));

  try {
    for (let i = 0; i < preparedSlides.length; i++) {
      const slide = preparedSlides[i]!;
      const { filename: pngFilename, safePath: pngPath } = validatedPngTargets[i]!;
      await resolveConfinedTargetPath(
        safeArtifactsDir,
        pngFilename,
        `slide screenshot "${pngFilename}"`,
      );
      const htmlPath = path.join(tempHtmlDir, `slide-${String(i + 1).padStart(2, "0")}.html`);
      const html = renderSlideHtml(title, slide, preparedSlides.length);
      await writeFile(htmlPath, html, "utf8");

      try {
        await execFileAsync(
          binaries.chromePath,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            `--window-size=${KETCHUP_WIDTH},${KETCHUP_HEIGHT}`,
            `--screenshot=${pngPath}`,
            `file://${htmlPath}`,
          ],
          { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return writeFallback(
          `Chrome slide screenshot failed on slide "${slide.input.id}": ${msg}`,
          slidePreviewPaths,
          slidePreviewUris,
        );
      }

      try {
        const st = await stat(pngPath);
        if (!st.isFile() || st.size === 0) {
          throw new Error("Empty screenshot file");
        }
      } catch {
        return writeFallback(
          `Chrome produced no PNG screenshot for slide "${slide.input.id}"`,
          slidePreviewPaths,
          slidePreviewUris,
        );
      }

      slidePreviewPaths.push(pngPath);
      slidePreviewUris.push(`${uriPrefix}/${pngFilename}`);
    }
  } finally {
    await rm(tempHtmlDir, { recursive: true, force: true }).catch(() => {});
  }

  // Step 2: Assemble MP4 with ffmpeg.
  if (!binaries.ffmpegPath || !(await isExecutable(binaries.ffmpegPath))) {
    return writeFallback(
      `ffmpeg binary unavailable (${binaries.ffmpegPath ?? "not found"})`,
      slidePreviewPaths,
      slidePreviewUris,
    );
  }

  const videoUri = `${uriPrefix}/${outputFilename}`;
  const tempVideoFilename = `.tmp-${randomUUID().slice(0, 8)}-${outputFilename}`;
  const { resolvedTarget: tempVideoPath } = await resolveConfinedTargetPath(
    safeArtifactsDir,
    tempVideoFilename,
    "temporary video output",
  );
  const ffmpegArgs = buildFfmpegArgs(
    slidePreviewPaths,
    preparedSlides.map((s) => s.holdSec),
    tempVideoPath,
  );

  try {
    await execFileAsync(binaries.ffmpegPath, ffmpegArgs, {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err) {
    await unlink(tempVideoPath).catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    return writeFallback(
      `ffmpeg encoding failed: ${msg}`,
      slidePreviewPaths,
      slidePreviewUris,
    );
  }

  // Step 3: Deterministically verify with ffprobe before committing temp MP4 to final path.
  if (!binaries.ffprobePath || !(await isExecutable(binaries.ffprobePath))) {
    await unlink(tempVideoPath).catch(() => {});
    return writeFallback(
      `ffprobe binary unavailable (${binaries.ffprobePath ?? "not found"})`,
      slidePreviewPaths,
      slidePreviewUris,
    );
  }

  let probe: KetchupProbeResult;
  try {
    probe = await probeMp4(binaries.ffprobePath, tempVideoPath);
  } catch (err) {
    await unlink(tempVideoPath).catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    return writeFallback(
      `ffprobe verification failed: ${msg}`,
      slidePreviewPaths,
      slidePreviewUris,
    );
  }

  const verifyErrors: string[] = [];
  if (probe.codecName !== "h264") {
    verifyErrors.push(`expected codec h264, got "${probe.codecName}"`);
  }
  if (probe.width !== KETCHUP_WIDTH || probe.height !== KETCHUP_HEIGHT) {
    verifyErrors.push(
      `expected ${KETCHUP_WIDTH}x${KETCHUP_HEIGHT}, got ${probe.width}x${probe.height}`,
    );
  }
  if (!Number.isFinite(probe.durationSec) || Math.abs(probe.durationSec - expectedDurationSec) > 0.5) {
    verifyErrors.push(
      `duration ${probe.durationSec}s outside ±0.5s of expected ${expectedDurationSec}s`,
    );
  }
  for (const s of preparedSlides) {
    if (s.holdSec < s.addedWords / 3) {
      verifyErrors.push(
        `slide "${s.input.id}" holdSec ${s.holdSec}s < addedWords/3 (${(s.addedWords / 3).toFixed(2)}s)`,
      );
    }
  }

  if (verifyErrors.length > 0) {
    await unlink(tempVideoPath).catch(() => {});
    return writeFallback(
      `ffprobe verification rejected output: ${verifyErrors.join("; ")}`,
      slidePreviewPaths,
      slidePreviewUris,
    );
  }

  await resolveConfinedTargetPath(
    safeArtifactsDir,
    outputFilename,
    `video output "${outputFilename}"`,
  );
  await rename(tempVideoPath, videoPath);

  const manifestSlides = makeManifestSlides(slidePreviewPaths.length);
  const manifest: KetchupManifest = {
    title,
    videoUri,
    videoFilename: outputFilename,
    durationSec: Number(probe.durationSec.toFixed(3)),
    expectedDurationSec,
    width: probe.width,
    height: probe.height,
    codec: probe.codecName,
    slides: manifestSlides,
    verified: true,
    fallback: false,
  };
  await resolveConfinedTargetPath(safeArtifactsDir, manifestFilename, "ketchup manifest");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    ok: true,
    fallback: false,
    verified: true,
    videoUri,
    videoPath,
    manifestUri,
    manifestPath,
    slidePreviewUris,
    slidePreviewPaths,
    durationSec: Number(probe.durationSec.toFixed(3)),
    expectedDurationSec,
    width: probe.width,
    height: probe.height,
    codec: probe.codecName,
    slides: manifestSlides,
    ffprobe: probe,
  };
}
