import { existsSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { PipelineSignatureError, verifyPipelineEndpointRequest } from "@editframe/api/pipelines";
import { detectFlashes } from "./detector.mjs";
import { MediaError, openWindowMedia } from "./media.mjs";

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_SCAN_MS = 75_000;

function send(response, status, body, headers) {
  if (response.destroyed) return;
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(body);
}

function sendError(response, { status, code, message }, headers) {
  send(response, status, JSON.stringify({ error: code, message }), headers);
}

async function readBody(request) {
  const tooLarge = new MediaError("request_too_large", "The endpoint payload is too large.", 413);
  if (Number(request.headers["content-length"]) > MAX_REQUEST_BYTES) throw tooLarge;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw tooLarge;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function authenticate(request, secret) {
  const body = await readBody(request);
  let payload;
  try {
    payload = await verifyPipelineEndpointRequest({ secret, headers: request.headers, body });
  } catch (error) {
    if (error instanceof PipelineSignatureError) {
      throw new MediaError("invalid_signature", "Expected a signed Factory request.", 401);
    }
    if (error instanceof SyntaxError) {
      throw new MediaError("invalid_payload", "Expected a JSON endpoint payload.", 400);
    }
    throw error;
  }
  if (payload?.idempotency_key !== request.headers["webhook-id"]) {
    throw new MediaError("invalid_payload", "The Factory request ID does not match.", 400);
  }
  return payload;
}

function outputFor(result, media, scanDurationMs) {
  const annotations = result.findings.map(({ kind, startMs, endMs, peakCount, region }) => {
    const start = Math.floor(startMs);
    const end = Math.ceil(endMs);
    return {
      kind,
      start_ms: start,
      end_ms: end,
      label: peakCount + " flashes in one second",
      track_id: media.trackId,
      keyframes: [
        {
          ...region,
          w: Math.min(region.w, 1 - region.x),
          h: Math.min(region.h, 1 - region.y),
          t_ms: end,
        },
      ],
    };
  });
  return {
    metadata: {
      frames_analyzed: result.framesAnalyzed,
      owned_frames_analyzed: result.ownedFramesAnalyzed,
      bytes_read: media.bytesRead,
      overlap_ms: media.overlapMs,
      video_duration_ms: media.videoDurationMs,
      no_video_frames_expected: media.noVideoFramesExpected,
      scan_duration_ms: scanDurationMs,
      findings: result.findings,
    },
    annotations,
  };
}

async function scan(payload, response, mediaOrigin) {
  const remaining = Date.parse(payload.deadline_at) - Date.now();
  if (!Number.isFinite(remaining)) {
    throw new MediaError("invalid_payload", "Expected the Factory deadline.", 400);
  }
  if (remaining <= 0)
    throw new MediaError("deadline_elapsed", "The Factory deadline elapsed.", 408);
  const disconnected = new AbortController();
  const cancel = () => disconnected.abort();
  response.once("close", cancel);
  const signal = AbortSignal.any([
    disconnected.signal,
    AbortSignal.timeout(Math.min(remaining, MAX_SCAN_MS)),
  ]);
  const started = performance.now();
  try {
    const media = await openWindowMedia(payload, { mediaOrigin, signal });
    let result = { framesAnalyzed: 0, ownedFramesAnalyzed: 0, findings: [] };
    try {
      if (!media.noVideoFramesExpected) {
        result = await detectFlashes(media.frames, {
          startMs: media.startMs,
          endMs: media.scanEndMs,
          overlapMs: media.overlapMs,
        });
      }
    } catch (error) {
      if (error instanceof RangeError) {
        throw new MediaError("invalid_frames", "The decoded frames changed dimensions or timing.");
      }
      throw error;
    }
    if (!media.noVideoFramesExpected && !result.ownedFramesAnalyzed) {
      throw new MediaError(
        "missing_coverage",
        "No decoded frames cover the assigned media window.",
      );
    }
    const body = JSON.stringify(outputFor(result, media, Math.round(performance.now() - started)));
    if (Buffer.byteLength(body) > MAX_OUTPUT_BYTES) {
      throw new MediaError("output_too_large", "The scan findings exceed the output limit.");
    }
    send(response, 200, body);
  } finally {
    response.off("close", cancel);
  }
}

export function createFlashServer({
  secret,
  mediaOrigin = "https://editframe.com",
  maxConcurrent = 1,
} = {}) {
  if (
    secret &&
    (!secret.startsWith("whsec_") || Buffer.from(secret.slice(6), "base64").length !== 32)
  ) {
    throw new Error("Expected the Factory endpoint's whsec_ signing secret.");
  }
  const trustedOrigin = new URL(mediaOrigin);
  if (
    !["http:", "https:"].includes(trustedOrigin.protocol) ||
    trustedOrigin.origin !== mediaOrigin
  ) {
    throw new Error("EDITFRAME_MEDIA_ORIGIN must be an HTTP(S) origin with no path.");
  }
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) {
    throw new Error("FLASH_WORKER_CONCURRENCY must be an integer between 1 and 8.");
  }

  let active = 0;
  return createServer(
    { requestTimeout: 15_000, headersTimeout: 5_000 },
    async (request, response) => {
      if (request.method === "GET" && request.url === "/healthz") {
        send(response, 200, '{"status":"ok"}');
        return;
      }
      if (request.method !== "POST" || request.url !== "/scan") {
        sendError(response, new MediaError("not_found", "Expected POST /scan.", 404));
        return;
      }

      try {
        if (!secret) {
          throw new MediaError(
            "service_unconfigured",
            "The signing secret is not configured.",
            503,
          );
        }
        const payload = await authenticate(request, secret);
        if (response.destroyed) return;
        if (active >= maxConcurrent) {
          sendError(response, new MediaError("busy", "All decode slots are in use.", 429), {
            "Retry-After": "2",
          });
          return;
        }
        active++;
        try {
          await scan(payload, response, trustedOrigin.origin);
        } finally {
          active--;
        }
      } catch (error) {
        request.resume();
        if (error instanceof MediaError) {
          sendError(response, error);
        } else {
          // Request bodies, media capability URLs and decoder output can contain private data.
          console.error("Flash endpoint failed with an unexpected error.");
          sendError(response, new MediaError("scan_failed", "The video scan did not finish.", 500));
        }
      }
    },
  );
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("PORT is invalid.");
  createFlashServer({
    secret: process.env.EDITFRAME_ENDPOINT_SECRET,
    mediaOrigin: process.env.EDITFRAME_MEDIA_ORIGIN,
    maxConcurrent: Number(process.env.FLASH_WORKER_CONCURRENCY ?? "1"),
  }).listen(port, "0.0.0.0");
}
