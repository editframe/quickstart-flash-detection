import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_MEDIA_BYTES = 96 * 1024 * 1024;
const MAX_WINDOW_MS = 30_000;
const MAX_PIXELS = 1920 * 1080;
const MAX_FRAMES = 2400;
const ROUNDING_MS = 2;

export class MediaError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function checkedRange(offset, size) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    !Number.isSafeInteger(offset + size)
  ) {
    throw new MediaError("invalid_index", "The media index contains an invalid byte range.");
  }
  return { start: offset, end: offset + size - 1 };
}

export function planRanges(index, trackId, { startMs, endMs }) {
  const track = index?.[trackId];
  if (
    track?.type !== "video" ||
    !Number.isFinite(track.timescale) ||
    track.timescale <= 0 ||
    !track.initSegment ||
    !Array.isArray(track.segments)
  ) {
    throw new MediaError("invalid_index", "The upload has no indexed video track.");
  }
  if (track.width * track.height > MAX_PIXELS) {
    throw new MediaError("unsupported_resolution", "The maximum frame size is 2,073,600 pixels.");
  }
  const { offset, size } = track.initSegment;
  const init = checkedRange(offset, size);
  const toMs = (ticks) => (ticks * 1000) / track.timescale;
  let first;
  let last;
  let previousEnd = init.end;
  let coverageEnd = startMs;
  for (const segment of track.segments) {
    if (
      !segment ||
      !Number.isFinite(segment.cts) ||
      !Number.isFinite(segment.duration) ||
      segment.duration <= 0
    ) {
      throw new MediaError(
        "invalid_index",
        "The media index contains an invalid presentation interval.",
      );
    }
    const range = checkedRange(segment.offset, segment.size);
    if (range.start <= previousEnd) {
      throw new MediaError("invalid_index", "The media index contains overlapping byte ranges.");
    }
    previousEnd = range.end;

    const start = toMs(segment.cts);
    const end = toMs(segment.cts + segment.duration);
    if (start >= endMs || end <= startMs) continue;
    if ((first || startMs > 0) && start > coverageEnd + ROUNDING_MS) {
      throw new MediaError(
        "missing_coverage",
        "The video index has a gap in coverage for this window.",
      );
    }
    first ??= range;
    last = range;
    coverageEnd = Math.max(coverageEnd, end);
  }
  if (!first || coverageEnd + ROUNDING_MS < endMs) {
    throw new MediaError(
      "missing_coverage",
      "The video index has incomplete coverage for this window.",
    );
  }
  const media = { start: first.start, end: last.end };
  if (size + media.end - media.start + 1 > MAX_MEDIA_BYTES) {
    throw new MediaError(
      "window_too_large",
      "The indexed video ranges exceed the scan byte limit.",
    );
  }
  return { init, media, byteLength: track.byteLength };
}

function mediaUrl(value, origin, path) {
  const url = URL.parse(value ?? "");
  if (!url || url.origin !== origin || url.pathname !== path || url.username || url.password) {
    throw new MediaError(
      "invalid_media_url",
      "Expected an Editframe-signed URL for the uploaded video.",
    );
  }
  return url;
}

async function readResponse(url, { signal, range, mediaOrigin }) {
  for (let redirects = 0; redirects <= 2; redirects++) {
    let response;
    try {
      response = await fetch(url, {
        redirect: "manual",
        signal,
        headers: range
          ? { Range: "bytes=" + range.start + "-" + range.end, "Accept-Encoding": "identity" }
          : undefined,
      });
    } catch {
      throw new MediaError("media_unavailable", "The video storage request did not complete.", 503);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("Location");
      const target = location ? URL.parse(location, url) : null;
      await response.body?.cancel();
      if (
        !target ||
        target.username ||
        target.password ||
        ![mediaOrigin, "https://storage.googleapis.com"].includes(target.origin)
      ) {
        throw new MediaError(
          "invalid_media_url",
          "The video storage redirect had an unexpected origin.",
        );
      }
      url = target;
      continue;
    }
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    const retryable = [401, 403, 408, 409, 429].includes(response.status) || response.status >= 500;
    throw new MediaError(
      "media_unavailable",
      "The indexed video could not be read.",
      retryable ? 503 : 422,
    );
  }
  throw new MediaError("invalid_media_url", "The video storage URL redirected too many times.");
}

async function* readBytes(response, maxBytes, index = false) {
  let count = 0;
  try {
    for await (const chunk of response.body) {
      count += chunk.length;
      if (count > maxBytes) {
        throw new MediaError(
          "media_too_large",
          "The video storage response exceeded its byte limit.",
        );
      }
      yield chunk;
    }
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError("media_unavailable", "The video storage response was interrupted.", 503);
  }
  if (!index && count !== maxBytes) {
    throw new MediaError("media_unavailable", "The video storage range ended early.", 503);
  }
}

async function* readRanges(url, ranges, { signal, mediaOrigin, addBytes }) {
  for (const range of [ranges.init, ranges.media]) {
    const response = await readResponse(url, { signal, range, mediaOrigin });
    const expected = "bytes " + range.start + "-" + range.end + "/";
    const actual = response.headers.get("Content-Range") ?? "";
    if (
      response.status !== 206 ||
      !actual.startsWith(expected) ||
      !/^\d+$/.test(actual.slice(expected.length)) ||
      (ranges.byteLength != null && actual !== expected + ranges.byteLength)
    ) {
      await response.body?.cancel();
      throw new MediaError("range_not_honored", "The requested byte range was not served.");
    }
    for await (const chunk of readBytes(response, range.end - range.start + 1)) {
      addBytes(chunk.length);
      yield chunk;
    }
  }
}

// Resolve only the chosen window against the same fragment index the Factory
// workers use. Neither bearer tokens nor media URLs are passed to FFmpeg.
export async function openWindowMedia(request, { mediaOrigin, signal, ffmpeg = "ffmpeg" }) {
  const { file, window, media } = request ?? {};
  const track = Array.isArray(file?.tracks)
    ? file.tracks.find((entry) => entry?.type === "video")
    : undefined;
  if (
    !Number.isSafeInteger(window?.start_ms) ||
    !Number.isSafeInteger(window?.end_ms) ||
    !Number.isSafeInteger(window?.overlap_ms) ||
    window.start_ms < 0 ||
    window.end_ms <= window.start_ms ||
    (Number.isSafeInteger(file?.duration_ms) && window.end_ms > file.duration_ms) ||
    window.end_ms - window.start_ms > MAX_WINDOW_MS ||
    window.overlap_ms < 0 ||
    window.overlap_ms >= window.end_ms - window.start_ms
  ) {
    throw new MediaError("invalid_window", "Expected an analysis window of up to 30 seconds.");
  }
  if (
    file?.status !== "ready" ||
    !/^[0-9a-f-]{36}$/i.test(file.id ?? "") ||
    !Number.isSafeInteger(track?.track_id) ||
    track.track_id <= 0 ||
    !media?.index_url ||
    !media?.source_url
  ) {
    throw new MediaError("unsupported_input", "Expected a completed Editframe video upload.");
  }

  const videoDurationMs = track.duration_ms ?? undefined;
  if (
    videoDurationMs !== undefined &&
    (!Number.isSafeInteger(videoDurationMs) || videoDurationMs <= 0)
  ) {
    throw new MediaError("invalid_duration", "The uploaded video has an invalid duration.");
  }
  const { start_ms: startMs, end_ms: endMs, overlap_ms: overlapMs } = window;
  // Factory plans against the longest track. Audio can outlast the video.
  const scanEndMs = Math.min(endMs, videoDurationMs ?? endMs);
  const span = { startMs, endMs, overlapMs, scanEndMs, videoDurationMs, trackId: track.track_id };
  const filePath = "/api/v1/files/" + file.id;
  const indexUrl = mediaUrl(media.index_url, mediaOrigin, filePath + "/index");
  const sourceUrl = mediaUrl(media.source_url, mediaOrigin, filePath + "/tracks/" + track.track_id);
  if (startMs + overlapMs >= scanEndMs) {
    return { ...span, noVideoFramesExpected: true, bytesRead: 0 };
  }
  const indexResponse = await readResponse(indexUrl, { signal, mediaOrigin });
  const indexChunks = [];
  let bytesRead = 0;
  for await (const chunk of readBytes(indexResponse, MAX_INDEX_BYTES, true)) {
    bytesRead += chunk.length;
    indexChunks.push(chunk);
  }
  let index;
  try {
    index = JSON.parse(Buffer.concat(indexChunks).toString("utf8"));
  } catch {
    throw new MediaError("invalid_index", "The upload did not return a readable video index.");
  }
  const ranges = planRanges(index, track.track_id, { startMs, endMs: scanEndMs });
  const addBytes = (size) => {
    bytesRead += size;
  };
  return {
    ...span,
    get bytesRead() {
      return bytesRead;
    },
    frames: decodeFrames(
      (decodeSignal) =>
        readRanges(sourceUrl, ranges, { signal: decodeSignal, mediaOrigin, addBytes }),
      scanEndMs,
      { ffmpeg, signal },
    ),
  };
}

// FFmpeg converts the YUV matrix to RGB with the source's transfer function.
// Bring BT.709 code values into sRGB for the detector's linear-light math.
const bt709ToSrgb = Uint8Array.from({ length: 256 }, (_, byte) => {
  const code = byte / 255;
  const linear = code < 0.081 ? code / 4.5 : ((code + 0.099) / 1.099) ** (1 / 0.45);
  const srgb = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.round(srgb * 255);
});

async function* frameDetails(logs) {
  let timeBase;
  let frame;
  for await (const line of logs) {
    if (!line.startsWith("[showinfo@source ")) continue;
    const base = /config in time_base: (\d+)\/(\d+)/.exec(line);
    if (base) timeBase = [Number(base[1]), Number(base[2])];

    const info = /\bn:\s*\d+\s+pts:\s*(-?\d+)\s+.*?\bs:(\d+)x(\d+)/.exec(line);
    if (info) {
      if (frame || !timeBase || timeBase.some((part) => !Number.isSafeInteger(part) || part <= 0)) {
        throw new MediaError("invalid_frames", "Decoded frames had an invalid time base.");
      }
      frame = {
        ptsMs: (Number(info[1]) * timeBase[0] * 1000) / timeBase[1],
        width: Number(info[2]),
        height: Number(info[3]),
      };
      continue;
    }

    const color = /color_space:(\S+) color_primaries:(\S+) color_trc:(\S+)/.exec(line);
    if (!color || !frame) continue;
    const [, matrix, primaries, transfer] = color;
    if (
      !["bt709", "gbr", "unknown"].includes(matrix) ||
      !["bt709", "unknown"].includes(primaries) ||
      !["bt709", "iec61966-2-1", "unknown"].includes(transfer)
    ) {
      throw new MediaError(
        "unsupported_color",
        "The scan supports SDR video with BT.709 or sRGB color.",
      );
    }
    yield { ...frame, recode: transfer !== "iec61966-2-1" };
    frame = undefined;
  }
  if (frame) throw new MediaError("invalid_frames", "Decoded video did not report its color.");
}

async function* decodeFrames(readInput, endMs, { ffmpeg, signal }) {
  const controller = new AbortController();
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const proc = spawn(
    ffmpeg,
    [
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "info",
      "-max_alloc",
      "67108864",
      "-xerror",
      "-err_detect",
      "explode",
      "-copyts",
      "-protocol_whitelist",
      "pipe",
      "-threads",
      "1",
      "-f",
      "mov",
      "-i",
      "pipe:0",
      "-map",
      "0:v:0",
      "-filter_threads",
      "1",
      "-vf",
      "showinfo@source=checksum=0,scale=in_color_matrix=bt709,format=rgb24",
      "-threads",
      "1",
      "-fps_mode",
      "passthrough",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "pipe"], signal: active },
  );
  let processError;
  proc.on("error", (error) => {
    processError = error;
  });
  const exited = new Promise((resolve) => proc.once("close", resolve));
  const logs = createInterface({ input: proc.stderr, crlfDelay: Infinity });
  const details = frameDetails(logs[Symbol.asyncIterator]());
  const fed = pipeline(Readable.from(readInput(active)), proc.stdin, { signal: active }).then(
    () => null,
    (error) => error,
  );
  let pending;
  let written = 0;
  let count = 0;
  let previousPts = -Infinity;

  try {
    for await (const chunk of proc.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        if (!pending) {
          const next = await details.next();
          if (next.done)
            throw new MediaError("invalid_frames", "Decoded video lost its frame timing.");
          const { ptsMs, width, height, recode } = next.value;
          if (++count > MAX_FRAMES || width * height > MAX_PIXELS) {
            throw new MediaError(
              "window_too_large",
              "The window exceeded the frame or resolution limit.",
            );
          }
          if (width <= 0 || height <= 0 || !Number.isFinite(ptsMs) || ptsMs <= previousPts) {
            throw new MediaError(
              "invalid_frames",
              "Decoded video had invalid dimensions or non-increasing presentation time.",
            );
          }
          previousPts = ptsMs;
          pending = { ptsMs, width, height, recode, rgb: Buffer.allocUnsafe(width * height * 3) };
        }
        const size = Math.min(pending.rgb.length - written, chunk.length - offset);
        chunk.copy(pending.rgb, written, offset, offset + size);
        written += size;
        offset += size;
        if (written === pending.rgb.length) {
          const { recode, ...frame } = pending;
          if (frame.ptsMs < endMs) {
            if (recode) {
              for (let index = 0; index < frame.rgb.length; index++) {
                frame.rgb[index] = bt709ToSrgb[frame.rgb[index]];
              }
            }
            yield frame;
          }
          pending = undefined;
          written = 0;
        }
      }
    }
    const inputError = await fed;
    const code = await exited;
    if (inputError instanceof MediaError) throw inputError;
    if (active.aborted || processError || code === null) {
      throw new MediaError("decoder_unavailable", "The video decoder did not complete.", 503);
    }
    if (inputError || code !== 0 || pending || count === 0 || !(await details.next()).done) {
      throw new MediaError(
        "invalid_frames",
        "The indexed video window could not be decoded completely.",
      );
    }
  } finally {
    logs.close();
    controller.abort();
    proc.kill("SIGKILL");
    await Promise.all([fed, exited]);
  }
}
