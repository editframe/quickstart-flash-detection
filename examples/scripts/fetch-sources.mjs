#!/usr/bin/env node
// Fetches the licensed demo media that `examples/<slug>/sources.json` files
// list into a content-addressed cache outside the checkout, verifying each
// file's size and sha256. Files are stored exactly as downloaded.
//
//   node examples/scripts/fetch-sources.mjs [--slug <slug>] [--check] [sources.json ...]
//
// With no slug or file it reads every sources.json under examples/. `--check`
// verifies the cache without downloading. Prints a JSON map of item id to the
// cached path on stdout and progress on stderr; exits non-zero when any item
// is missing or fails verification.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const EXAMPLES_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const USER_AGENT = "editframe-example-sources/1 (+https://editframe.com)";
const ATTEMPTS = 3;

export function cacheDirectory(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(base, "editframe", "example-sources");
}

export function cachedPath(item, directory) {
  const extension = path.extname(new URL(item.download_url).pathname).toLowerCase();
  return path.join(directory, `${item.sha256}${extension}`);
}

export async function sourceFiles({ slug, files = [] } = {}) {
  if (files.length > 0) return files.map((file) => path.resolve(file));
  if (slug) return [path.join(EXAMPLES_DIR, slug, "sources.json")];
  const entries = await readdir(EXAMPLES_DIR, { withFileTypes: true });
  const found = [];
  for (const entry of entries.filter((entry) => entry.isDirectory())) {
    const file = path.join(EXAMPLES_DIR, entry.name, "sources.json");
    if (await stat(file).catch(() => null)) found.push(file);
  }
  return found.sort();
}

export async function loadItems(files) {
  const byId = new Map();
  for (const file of files) {
    const document = JSON.parse(await readFile(file, "utf8"));
    for (const item of document.items ?? []) {
      for (const field of ["id", "download_url", "sha256", "bytes"]) {
        if (item[field] === undefined || item[field] === null) {
          throw new Error(`${file}: item ${item.id ?? "(no id)"} has no ${field}.`);
        }
      }
      if (!/^[0-9a-f]{64}$/.test(item.sha256)) {
        throw new Error(`${file}: item ${item.id} has a malformed sha256.`);
      }
      const existing = byId.get(item.id);
      if (existing && existing.sha256 !== item.sha256) {
        throw new Error(`${file}: item ${item.id} is listed with different contents elsewhere.`);
      }
      byId.set(item.id, item);
    }
  }
  return [...byId.values()];
}

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Returns "verified", "missing" or a description of the mismatch. */
export async function verifyCached(item, file) {
  const info = await stat(file).catch(() => null);
  if (!info) return "missing";
  if (info.size !== item.bytes) return `has ${info.size} bytes, expected ${item.bytes}`;
  const actual = await sha256File(file);
  return actual === item.sha256 ? "verified" : `has sha256 ${actual}`;
}

function retryable(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function download(item, file, log) {
  const partial = `${file}.partial-${process.pid}`;
  let lastError;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const response = await fetch(item.download_url, {
        redirect: "follow",
        headers: { "user-agent": USER_AGENT },
      });
      if (!response.ok || !response.body) {
        const error = new Error(`GET ${item.download_url} answered ${response.status}.`);
        await response.body?.cancel();
        if (!retryable(response.status)) throw Object.assign(error, { final: true });
        const retryAfter = response.headers.get("retry-after");
        const wait = /^\d+$/.test(retryAfter ?? "") ? Number(retryAfter) : 2 ** attempt;
        throw Object.assign(error, { waitSeconds: Math.min(wait, 60) });
      }
      const hash = createHash("sha256");
      let bytes = 0;
      const measure = new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk);
          bytes += chunk.length;
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), measure, createWriteStream(partial));
      const actual = hash.digest("hex");
      if (bytes !== item.bytes || actual !== item.sha256) {
        throw Object.assign(
          new Error(
            `${item.download_url} gave ${bytes} bytes with sha256 ${actual}, expected ${item.bytes} bytes with sha256 ${item.sha256}.`,
          ),
          { final: true },
        );
      }
      await rename(partial, file);
      return;
    } catch (error) {
      lastError = error;
      await rm(partial, { force: true });
      if (error.final || attempt === ATTEMPTS) break;
      const seconds = error.waitSeconds ?? 2 ** attempt;
      log(`${item.id}: ${error.message} Retrying in ${seconds}s.`);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
  throw lastError;
}

/**
 * Ensures every item is in the cache. Returns the id-to-path map of verified
 * items and the failures; `check` only verifies.
 */
export async function fetchSources(
  items,
  { directory = cacheDirectory(), check = false, log = () => {} } = {},
) {
  await mkdir(directory, { recursive: true });
  const paths = {};
  const failures = [];
  for (const item of items) {
    const file = cachedPath(item, directory);
    const state = await verifyCached(item, file);
    if (state === "verified") {
      log(`${item.id}: cached`);
      paths[item.id] = file;
      continue;
    }
    if (check) {
      failures.push({
        id: item.id,
        error: state === "missing" ? "not in the cache" : `cached file ${state}`,
      });
      continue;
    }
    if (state !== "missing") {
      log(`${item.id}: cached file ${state}; downloading again`);
      await rm(file, { force: true });
    }
    try {
      log(`${item.id}: downloading ${item.bytes} bytes`);
      await download(item, file, log);
      paths[item.id] = file;
    } catch (error) {
      failures.push({ id: item.id, error: error.message });
    }
  }
  return { paths, failures };
}

function parseArguments(argv) {
  const options = { check: false, files: [] };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (argument === "--slug") {
      options.slug = argv[++index];
      if (!options.slug) throw new Error("--slug needs a use-case slug.");
    } else if (argument.startsWith("--")) throw new Error(`Unknown option ${argument}.`);
    else options.files.push(argument);
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const items = await loadItems(await sourceFiles(options));
  const log = (message) => process.stderr.write(`${message}\n`);
  const { paths, failures } = await fetchSources(items, { check: options.check, log });
  process.stdout.write(`${JSON.stringify(paths, null, 2)}\n`);
  for (const failure of failures) log(`${failure.id}: ${failure.error}`);
  if (failures.length > 0) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
