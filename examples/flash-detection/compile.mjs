const kinds = new Set(["flash.general", "flash.red"]);

function validFinding(finding, window) {
  if (!finding || !kinds.has(finding.kind)) return false;
  const { startMs, endMs, peakCount, region, affectedFraction } = finding;
  return (
    Number.isFinite(startMs) &&
    startMs >= window.startMs &&
    Number.isFinite(endMs) &&
    endMs >= startMs &&
    endMs >= window.startMs + window.overlapMs &&
    endMs < window.endMs &&
    Number.isInteger(peakCount) &&
    peakCount > 3 &&
    Number.isFinite(affectedFraction) &&
    affectedFraction > 0 &&
    affectedFraction <= 1 &&
    region &&
    [region.x, region.y, region.w, region.h].every(Number.isFinite) &&
    region.x >= 0 &&
    region.y >= 0 &&
    region.w > 0 &&
    region.h > 0 &&
    region.x + region.w <= 1 + Number.EPSILON &&
    region.y + region.h <= 1 + Number.EPSILON
  );
}

function scanPerformance(windows) {
  const boundaries = [];
  let bytesRead = 0;
  for (const { bytes, pickedUpAt, completedAt } of windows) {
    const start = Date.parse(pickedUpAt);
    const end = Date.parse(completedAt);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end <= start ||
      !Number.isSafeInteger(bytes)
    ) {
      return null;
    }
    bytesRead += bytes;
    boundaries.push([start, 1], [end, -1]);
  }
  if (boundaries.length === 0) return null;
  boundaries.sort(
    ([left, deltaLeft], [right, deltaRight]) => left - right || deltaLeft - deltaRight,
  );
  let parallelism = 0;
  let peakParallelism = 0;
  for (const [, delta] of boundaries) {
    parallelism += delta;
    peakParallelism = Math.max(peakParallelism, parallelism);
  }
  return { bytesRead, peakParallelism, wallMs: boundaries.at(-1)[0] - boundaries[0][0] };
}

function mergeEpisodes(findings) {
  const latest = new Map();
  const episodes = [];
  for (const finding of findings.sort((left, right) => left.endMs - right.endMs)) {
    const previous = latest.get(finding.kind);
    if (!previous || previous.endMs < finding.startMs) {
      const episode = { ...finding };
      latest.set(episode.kind, episode);
      episodes.push(episode);
      continue;
    }
    previous.startMs = Math.min(previous.startMs, finding.startMs);
    previous.endMs = finding.endMs;
    previous.peakCount = Math.max(previous.peakCount, finding.peakCount);
    previous.affectedFraction = Math.max(previous.affectedFraction, finding.affectedFraction);
    const first = previous.region;
    const second = finding.region;
    const x = Math.min(first.x, second.x);
    const y = Math.min(first.y, second.y);
    previous.region = {
      x,
      y,
      w: Math.max(first.x + first.w, second.x + second.w) - x,
      h: Math.max(first.y + first.h, second.y + second.h) - y,
    };
  }
  return episodes.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
}

/** Collect the latest accepted output of each Factory window into one report. */
export function compileFlashReport({
  durationMs,
  videoDurationMs = durationMs,
  runStatus,
  outputs,
}) {
  const windows = [];
  const findings = [];
  const seen = new Set();
  let complete =
    runStatus === "succeeded" &&
    Number.isSafeInteger(durationMs) &&
    Number.isSafeInteger(videoDurationMs) &&
    videoDurationMs > 0 &&
    videoDurationMs <= durationMs;
  for (const { window, output } of outputs) {
    const metadata = output?.metadata;
    const overlapMs = metadata?.overlap_ms;
    if (
      !window ||
      !Number.isSafeInteger(window.index) ||
      window.index < 0 ||
      !Number.isSafeInteger(window.start_ms) ||
      window.start_ms < 0 ||
      !Number.isSafeInteger(window.end_ms) ||
      !Number.isSafeInteger(overlapMs) ||
      overlapMs < 0 ||
      window.start_ms + overlapMs >= window.end_ms ||
      seen.has(window.index)
    ) {
      complete = false;
      continue;
    }
    seen.add(window.index);
    const range = {
      index: window.index,
      startMs: window.start_ms,
      endMs: window.end_ms,
      overlapMs,
    };
    windows.push({
      ...range,
      framesAnalyzed: metadata.frames_analyzed,
      bytes: metadata.bytes_read,
      pickedUpAt: window.picked_up_at,
      completedAt: window.completed_at,
    });
    if (metadata.no_video_frames_expected === true) {
      if (
        metadata.video_duration_ms !== videoDurationMs ||
        range.startMs + overlapMs < videoDurationMs ||
        metadata.frames_analyzed !== 0 ||
        metadata.owned_frames_analyzed !== 0 ||
        metadata.bytes_read !== 0 ||
        !Array.isArray(metadata.findings) ||
        metadata.findings.length !== 0
      )
        complete = false;
      continue;
    }
    if (
      !Number.isSafeInteger(metadata.frames_analyzed) ||
      metadata.frames_analyzed <= 0 ||
      !Number.isSafeInteger(metadata.owned_frames_analyzed) ||
      metadata.owned_frames_analyzed <= 0 ||
      !Array.isArray(metadata.findings)
    ) {
      complete = false;
      continue;
    }
    for (const finding of metadata.findings) {
      if (!validFinding(finding, range)) {
        complete = false;
        continue;
      }
      findings.push(finding);
    }
  }
  windows.sort((left, right) => left.index - right.index);
  let coveredThrough = 0;
  for (const [index, window] of windows.entries()) {
    if (window.index !== index || window.startMs + window.overlapMs !== coveredThrough) {
      complete = false;
    }
    coveredThrough = window.endMs;
  }
  if (coveredThrough !== durationMs) complete = false;
  return {
    status: complete ? (findings.length ? "review" : "no-flags") : "incomplete",
    durationMs,
    windows: windows.map(({ index, startMs, endMs, overlapMs, framesAnalyzed }) => ({
      index,
      startMs,
      endMs,
      overlapMs,
      framesAnalyzed,
    })),
    findings: mergeEpisodes(findings),
    performance: scanPerformance(windows),
  };
}
