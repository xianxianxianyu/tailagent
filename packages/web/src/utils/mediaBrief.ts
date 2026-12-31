import type { RoomEnvelope } from "../api/types.ts";

export interface MediaBriefData {
  title: string;
  videoUrl: string | null;
  durationSec: number | null;
  slideCount: number | null;
  verified: boolean;
  fallback: boolean;
  fallbackReason: string | null;
  slidePreviewUrls: string[];
}

export function resolveArtifactHttpUrl(rawUri: string, fallbackWorkspaceSlug?: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.includes("\\") || trimmed.includes("\0")) return "";
  if (trimmed.startsWith("/api/runs/")) {
    const apiMatch = /^\/api\/runs\/([^/?#\s\\]+)\/([^/?#\s\\]+)\/artifacts\/([^?#\s\\]+)$/.exec(
      trimmed,
    );
    if (!apiMatch?.[1] || !apiMatch[2] || !apiMatch[3]) return "";
    if (
      apiMatch[1] === "." ||
      apiMatch[1] === ".." ||
      apiMatch[2] === "." ||
      apiMatch[2] === ".."
    ) {
      return "";
    }
    const relSegs = apiMatch[3].split("/");
    if (relSegs.some((seg) => !seg || seg === "." || seg === "..")) return "";
    return trimmed;
  }
  const match = /^tailagent:\/\/run\/([a-zA-Z0-9._-]+)\/artifacts\/([^?#\s\\]+)$/.exec(trimmed);
  if (match?.[1] && match[2]) {
    if (match[1] === "." || match[1] === ".." || match[1].includes("..")) return "";
    const relSegs = match[2].split("/");
    if (relSegs.some((seg) => !seg || seg === "." || seg === "..")) return "";
    const wsSlug =
      fallbackWorkspaceSlug && fallbackWorkspaceSlug.trim() && fallbackWorkspaceSlug.trim() !== "home"
        ? fallbackWorkspaceSlug.trim()
        : "_auto";
    const encodedRel = relSegs.map((seg) => encodeURIComponent(seg)).join("/");
    return `/api/runs/${encodeURIComponent(wsSlug)}/${encodeURIComponent(match[1])}/artifacts/${encodedRel}`;
  }
  return "";
}

export function extractMediaBrief(
  msg: RoomEnvelope,
  fallbackWorkspaceSlug?: string,
): MediaBriefData | null {
  const payload = msg.structuredPayload;
  const nested =
    payload &&
    typeof payload.mediaBrief === "object" &&
    payload.mediaBrief !== null &&
    !Array.isArray(payload.mediaBrief)
      ? (payload.mediaBrief as Record<string, unknown>)
      : null;
  const src = nested ?? payload ?? null;

  const wsFromPayload =
    src && typeof src.workspaceSlug === "string" && src.workspaceSlug.trim()
      ? src.workspaceSlug.trim()
      : fallbackWorkspaceSlug && fallbackWorkspaceSlug.trim() && fallbackWorkspaceSlug.trim() !== "home"
        ? fallbackWorkspaceSlug.trim()
        : "_auto";

  const rawVideoCandidate =
    (src && typeof src.videoUrl === "string" && src.videoUrl.trim() ? src.videoUrl.trim() : null) ??
    (src && typeof src.primaryVideoUri === "string" && src.primaryVideoUri.trim()
      ? src.primaryVideoUri.trim()
      : null) ??
    (src && typeof src.videoUri === "string" && src.videoUri.trim() ? src.videoUri.trim() : null);

  let fallback = Boolean(src?.fallback === true);
  const fallbackReason =
    src && typeof src.fallbackReason === "string" && src.fallbackReason.trim()
      ? src.fallbackReason.trim()
      : null;

  const rawPreviews = Array.isArray(src?.slidePreviewUrls)
    ? src.slidePreviewUrls
    : Array.isArray(src?.slidePreviewUris)
      ? src.slidePreviewUris
      : [];
  const slidePreviewUrls = rawPreviews
    .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
    .map((u) => resolveArtifactHttpUrl(u, wsFromPayload))
    .filter((u) => u.length > 0);

  let bodyVideoUri: string | null = null;
  if (!rawVideoCandidate) {
    const tailMatch = /tailagent:\/\/run\/[^\s)"'`<>]+\/artifacts\/[^\s)"'`<>]+\.mp4/i.exec(msg.body);
    if (tailMatch?.[0]) {
      bodyVideoUri = tailMatch[0];
    } else {
      const apiMatch = /\/api\/runs\/[^\s)"'`<>]+\/artifacts\/[^\s)"'`<>]+\.mp4/i.exec(msg.body);
      if (apiMatch?.[0]) {
        bodyVideoUri = apiMatch[0];
      }
    }
  }

  const chosenVideo = rawVideoCandidate ?? bodyVideoUri;
  const resolvedVideoUrl = chosenVideo
    ? resolveArtifactHttpUrl(chosenVideo, wsFromPayload) || null
    : null;

  if (!resolvedVideoUrl && !fallback && slidePreviewUrls.length === 0) {
    return null;
  }

  if (!resolvedVideoUrl && (fallbackReason || slidePreviewUrls.length > 0)) {
    fallback = true;
  }

  const title =
    (src && typeof src.title === "string" && src.title.trim() ? src.title.trim() : null) ??
    "Morning Ketchup Brief";
  const durationSec =
    src && typeof src.durationSec === "number" && Number.isFinite(src.durationSec)
      ? src.durationSec
      : null;
  const slideCount =
    src && typeof src.slideCount === "number" && Number.isFinite(src.slideCount)
      ? src.slideCount
      : slidePreviewUrls.length > 0
        ? slidePreviewUrls.length
        : null;
  const verified = Boolean(src?.verified === true || src?.verifiedHold === true);

  return {
    title,
    videoUrl: resolvedVideoUrl,
    durationSec,
    slideCount,
    verified,
    fallback,
    fallbackReason,
    slidePreviewUrls,
  };
}
