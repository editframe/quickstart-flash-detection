const FLASH_PERIOD_MS = 1000;
const MAX_TILE_EDGE = 32;
const CHANGE_EPSILON = 1e-12;
const FLASH_KINDS = ["flash.general", "flash.red"];

const LINEAR_RGB = Float64Array.from({ length: 256 }, (_, byte) => {
  const value = byte / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});

function chromaticity(red, green, blue) {
  const x = 0.4124564 * red + 0.3575761 * green + 0.1804375 * blue;
  const y = 0.2126729 * red + 0.7151522 * green + 0.072175 * blue;
  const z = 0.0193339 * red + 0.119192 * green + 0.9503041 * blue;
  const denominator = x + 15 * y + 3 * z;
  return denominator === 0 ? null : { u: (4 * x) / denominator, v: (9 * y) / denominator };
}

const WHITE = chromaticity(1, 1, 1);
const RED = chromaticity(1, 0, 0);

function generalTransition(from, to) {
  return Math.abs(to.value - from.value) >= 0.1 && Math.min(to.value, from.value) < 0.8;
}

function redTransition(from, to) {
  const deltaU = to.u - from.u;
  const deltaV = to.v - from.v;
  return (from.saturated || to.saturated) && deltaU * deltaU + deltaV * deltaV > 0.2 ** 2;
}

function transitionTrack() {
  return { previous: null, origin: null, direction: 0, current: null, history: [] };
}

function tileGrid(width, height) {
  const tileWidth = Math.min(MAX_TILE_EDGE, Math.ceil(width / 64));
  const tileHeight = Math.min(MAX_TILE_EDGE, Math.ceil(height / 36));
  const tiles = [];
  for (let y = 0; y < height; y += tileHeight) {
    for (let x = 0; x < width; x += tileWidth) {
      const right = Math.min(x + tileWidth, width);
      const bottom = Math.min(y + tileHeight, height);
      tiles.push({
        x,
        y,
        right,
        bottom,
        area: (right - x) * (bottom - y),
        general: transitionTrack(),
        red: transitionTrack(),
      });
    }
  }
  return tiles;
}

function countFlashes(history, current, sinceMs) {
  const previous = history.at(-1);
  if (!previous || previous.startMs < sinceMs || previous.direction === current.direction) {
    return null;
  }

  // Reserve the last two changes for the flash that gives this decision its anchor.
  // In the remaining history, pairing the first available opposing changes gives
  // the most pairs without assigning the same change to two flashes.
  let startMs = previous.startMs;
  let peakCount = 1;
  let pending = null;
  for (let i = 0; i < history.length - 1; i += 1) {
    const transition = history[i];
    if (transition.startMs < sinceMs) continue;
    if (pending && pending.direction !== transition.direction) {
      startMs = Math.min(startMs, pending.startMs);
      peakCount += 1;
      pending = null;
    } else {
      pending = transition;
    }
  }
  return peakCount > 3 ? { startMs, peakCount } : null;
}

function observe(track, sample, qualifies) {
  const previous = track.previous;
  track.previous = sample;
  if (!previous) return null;
  const movement = sample.value - previous.value;
  if (Math.abs(movement) < CHANGE_EPSILON) return null;
  const direction = Math.sign(movement);

  const sinceMs = sample.ptsMs - FLASH_PERIOD_MS;
  if (direction !== track.direction) {
    if (track.current) track.history.push(track.current);
    while (track.history.length > 0 && track.history[0].startMs < sinceMs) track.history.shift();
    track.origin = previous;
    track.direction = direction;
    track.current = null;
  }

  if (track.current || track.origin.ptsMs < sinceMs || !qualifies(track.origin, sample))
    return null;
  track.current = { startMs: track.origin.ptsMs, direction };
  return countFlashes(track.history, track.current, sinceMs);
}

function inspectTile(tile, frame) {
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let y = tile.y; y < tile.bottom; y += 1) {
    let offset = (y * frame.width + tile.x) * 3;
    for (let x = tile.x; x < tile.right; x += 1) {
      red += LINEAR_RGB[frame.rgb[offset]];
      green += LINEAR_RGB[frame.rgb[offset + 1]];
      blue += LINEAR_RGB[frame.rgb[offset + 2]];
      offset += 3;
    }
  }

  const { ptsMs } = frame;
  const luminance = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / tile.area;
  const total = red + green + blue;
  const { u, v } = chromaticity(red, green, blue) ?? WHITE;
  const redProjection = (u - WHITE.u) * (RED.u - WHITE.u) + (v - WHITE.v) * (RED.v - WHITE.v);
  return [
    observe(tile.general, { value: luminance, ptsMs }, generalTransition),
    observe(
      tile.red,
      { value: redProjection, ptsMs, u, v, saturated: red >= 0.8 * total && total > 0 },
      redTransition,
    ),
  ];
}

function includeTile(region, tile, decision) {
  if (!region) {
    const { x, y, right, bottom, area } = tile;
    return { ...decision, x, y, right, bottom, area };
  }
  region.startMs = Math.min(region.startMs, decision.startMs);
  region.peakCount = Math.max(region.peakCount, decision.peakCount);
  region.x = Math.min(region.x, tile.x);
  region.y = Math.min(region.y, tile.y);
  region.right = Math.max(region.right, tile.right);
  region.bottom = Math.max(region.bottom, tile.bottom);
  region.area += tile.area;
  return region;
}

function addFinding(findings, region, frame, kind, startMs) {
  const { width, height, ptsMs: endMs } = frame;
  const affectedFraction = region.area / (width * height);
  const findingStartMs = Math.max(startMs, region.startMs);
  const previous = findings.at(-1);
  if (previous && previous.endMs >= findingStartMs) {
    previous.startMs = Math.min(previous.startMs, findingStartMs);
    previous.endMs = endMs;
    previous.peakCount = Math.max(previous.peakCount, region.peakCount);
    previous.affectedFraction = Math.max(previous.affectedFraction, affectedFraction);
    previous.x = Math.min(previous.x, region.x);
    previous.y = Math.min(previous.y, region.y);
    previous.right = Math.max(previous.right, region.right);
    previous.bottom = Math.max(previous.bottom, region.bottom);
  } else {
    findings.push({ ...region, startMs: findingStartMs, endMs, kind, affectedFraction });
  }
}

/**
 * Screen decoded SDR sRGB frames by presentation time. Average linear RGB in
 * spatial tiles (one pixel each through 64×36) before measuring changes.
 * General flashes use opposing luminance changes. Red uses the W3C color
 * thresholds and direction projected onto the sRGB white-to-red axis, with
 * black treated as neutral because black has no defined chromaticity.
 *
 * Count complete opposing changes that start and qualify inside each rolling
 * second. This bounds overlap context without sharing phase state. Turning
 * points use decoded samples, so subtle motion, gradual transitions and
 * mixed changes within a tile can affect detection. The area is the largest
 * fraction of tiles that exceed the count at the same PTS in the finding.
 * Apply visual-angle, playback and pattern-exception criteria separately.
 */
export async function detectFlashes(frames, { startMs = 0, endMs = Infinity, overlapMs = 0 } = {}) {
  if (
    !Number.isFinite(startMs) ||
    startMs < 0 ||
    typeof endMs !== "number" ||
    !(endMs > startMs) ||
    !Number.isFinite(overlapMs) ||
    overlapMs < 0 ||
    startMs + overlapMs >= endMs
  ) {
    throw new RangeError("Invalid flash detector window");
  }

  const ownedStartMs = startMs + overlapMs;
  const findingsByKind = FLASH_KINDS.map(() => []);
  let framesAnalyzed = 0;
  let ownedFramesAnalyzed = 0;
  let lastPTS = -Infinity;
  let width;
  let height;
  let tiles;
  for await (const frame of frames) {
    if (!Number.isFinite(frame.ptsMs) || frame.ptsMs <= lastPTS) {
      throw new RangeError("Frame timestamps must be finite and strictly increasing");
    }
    lastPTS = frame.ptsMs;
    if (frame.ptsMs >= endMs) continue;

    if (width === undefined) {
      ({ width, height } = frame);
      if (
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width < 1 ||
        height < 1
      ) {
        throw new RangeError("Invalid frame dimensions");
      }
    }
    if (frame.width !== width || frame.height !== height) {
      throw new RangeError("Frame dimensions changed during analysis");
    }
    if (!(frame.rgb instanceof Uint8Array) || frame.rgb.byteLength !== width * height * 3) {
      throw new RangeError("Invalid frame RGB data");
    }
    tiles ??= tileGrid(width, height);

    if (frame.ptsMs >= startMs) framesAnalyzed += 1;
    const owned = frame.ptsMs >= ownedStartMs;
    if (owned) ownedFramesAnalyzed += 1;
    const regions = [null, null];
    for (const tile of tiles) {
      const decisions = inspectTile(tile, frame);
      if (!owned) continue;
      for (let index = 0; index < decisions.length; index += 1) {
        if (decisions[index]) regions[index] = includeTile(regions[index], tile, decisions[index]);
      }
    }
    for (let index = 0; index < regions.length; index += 1) {
      if (regions[index])
        addFinding(findingsByKind[index], regions[index], frame, FLASH_KINDS[index], startMs);
    }
  }

  const findings = findingsByKind
    .flat()
    .map(({ x, y, right, bottom, area: _area, ...finding }) => ({
      ...finding,
      region: { x: x / width, y: y / height, w: (right - x) / width, h: (bottom - y) / height },
    }));
  findings.sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.kind.localeCompare(b.kind),
  );
  return { framesAnalyzed, ownedFramesAnalyzed, findings };
}
