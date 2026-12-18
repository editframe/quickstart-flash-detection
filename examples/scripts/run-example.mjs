#!/usr/bin/env node
// Runs an example's pipeline over its licensed sources in an Editframe
// organization and saves everything the runs produced for review.
//
//   node examples/scripts/run-example.mjs <slug> [--items id,id] [--review approve|reject|wait]
//                                         [--files <source-id-to-file-id.json>]
//                                         [--group <group-id>] [--fresh] [--out <dir>]
//
// Reads examples/<slug>/pipeline.json, its sources.json and, when present,
// examples/<slug>/example.json:
//   { "name": "<pipeline name>", "items": ["<source id>", ...], "review": "approve", "max_in_flight": 4 }
// The pipeline is found by name, or created, and gets a new version when the
// definition changed. A group starts one run per item, read in place from its
// download URL, which must be MP4 or MOV, or from its uploaded file in --files.
// The same version and inputs
// return the earlier group unless --fresh is given, and --group collects an
// earlier group again. Reviews are approved unchanged by default, as a
// reviewer accepting every result would.
//
// Requests authenticate with EDITFRAME_TOKEN against EDITFRAME_HOST (default
// https://editframe.com). Results go to <out>/<slug>/<group-id>/ (default out:
// $XDG_CACHE_HOME/editframe/example-runs): summary.json with the definition of
// the pipeline version the runs used, and per item run.json,
// outputs/<namespace>.json, media/<file>.mp4 and artifacts/<name>.
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { cacheDirectory, cachedPath } from "./fetch-sources.mjs";

const EXAMPLES_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TERMINAL_RUN = new Set(["succeeded", "failed", "filtered", "cancelled"]);
const POLL_MS = 10_000;
const TIMEOUT_MS = 3 * 60 * 60_000;

export function runsDirectory(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(base, "editframe", "example-runs");
}

/** The example's configuration, with its pipeline name and the source items to run. */
export function exampleConfig(slug, sources, config = {}, only = []) {
  const videos = sources.items.filter((item) => item.kind === "video");
  const wanted = only.length > 0 ? only : (config.items ?? videos.map((item) => item.id));
  const items = wanted.map((id) => {
    const item = videos.find((candidate) => candidate.id === id);
    if (!item) throw new Error(`${slug}: sources.json has no video ${id}.`);
    return item;
  });
  return {
    name: config.name ?? `example-${slug}`,
    review: config.review ?? "approve",
    maxInFlight: config.max_in_flight ?? 4,
    items,
  };
}

/**
 * The URL a run reads an item from. A URL source must be MP4 or MOV, so an
 * item in another container runs through its example's own runner, which
 * uploads it converted.
 */
export function sourceUrl(slug, item) {
  if (!/\.(webm|mkv|ogv|avi)$/i.test(new URL(item.download_url).pathname)) return item.download_url;
  const runner = path.join(EXAMPLES_DIR, slug, "run.mjs");
  throw new Error(
    `${slug}: ${item.id} is not MP4 or MOV, which a URL source needs` +
      (existsSync(runner)
        ? `; run node examples/${slug}/run.mjs, which uploads it as MP4.`
        : "; upload it and pass its file ID with --files."),
  );
}

/** Resolve one run input per source before creating the group. */
export function sourceRuns(slug, items, uploadedFiles = {}) {
  if (!uploadedFiles || typeof uploadedFiles !== "object" || Array.isArray(uploadedFiles)) {
    throw new Error(`${slug}: --files expected an object mapping source IDs to file IDs.`);
  }
  return items.map((item) => {
    if (!Object.hasOwn(uploadedFiles, item.id)) {
      return { external_id: item.id, source_url: sourceUrl(slug, item) };
    }
    const fileId = uploadedFiles[item.id];
    if (typeof fileId !== "string" || !fileId.trim()) {
      throw new Error(`${slug}: ${item.id} needs a non-empty file ID.`);
    }
    return { external_id: item.id, file_id: fileId.trim() };
  });
}

/**
 * The files a step output names: a step's own output file, and each render of
 * a render step, named after the step and the render.
 */
export function mediaOf(namespace, metadata) {
  if (!metadata || typeof metadata !== "object") return [];
  const found = [];
  const add = (name, url, fileId) => {
    if (typeof url === "string" && url.startsWith("http"))
      found.push({ name, url, file_id: fileId });
  };
  add(namespace, metadata.output_url, metadata.output_file_id ?? metadata.file_id);
  for (const render of Array.isArray(metadata.renders) ? metadata.renders : []) {
    const label = String(render.name ?? render.index ?? found.length).replace(/[^\w.-]+/g, "-");
    add(`${namespace}-${label}`, render.output_url, render.output_file_id);
  }
  if (typeof metadata.url === "string" && typeof metadata.file_id === "string") {
    add(namespace, metadata.url, metadata.file_id);
  }
  return found;
}

/** The definition of a pipeline version, or null when the version is gone. */
export async function pipelineDefinition(request, pipelineId, version) {
  if (!pipelineId || !version) return null;
  try {
    const { data } = await request("GET", `/api/v1/pipelines/${pipelineId}/versions/${version}`);
    return data?.definition ?? null;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export function client(env) {
  const token = env.EDITFRAME_TOKEN;
  if (!token)
    throw new Error(
      "Set EDITFRAME_TOKEN to an API key of the organization that runs the pipeline.",
    );
  const host = (env.EDITFRAME_HOST ?? "https://editframe.com").replace(/\/$/, "");
  const request = async (method, route, body, headers = {}) => {
    const options = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    };
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${host}${route}`, options);
      const text = await response.text();
      if (response.ok) return { status: response.status, data: text ? JSON.parse(text) : null };
      if ((response.status >= 500 || response.status === 429) && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
        continue;
      }
      throw Object.assign(new Error(`${method} ${route}: ${response.status} ${text}`), {
        status: response.status,
      });
    }
  };
  const download = async (url, file) => {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "follow",
    });
    if (!response.ok || !response.body) throw new Error(`GET ${url}: ${response.status}`);
    const partial = `${file}.partial-${process.pid}`;
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    await rename(partial, file);
  };
  return { request, download };
}

export async function pages(request, route, key) {
  const items = [];
  let cursor;
  do {
    const separator = route.includes("?") ? "&" : "?";
    const query = cursor
      ? `${separator}limit=100&cursor=${encodeURIComponent(cursor)}`
      : `${separator}limit=100`;
    const { data } = await request("GET", `${route}${query}`);
    items.push(...data[key]);
    cursor = data.next_cursor;
  } while (cursor);
  return items;
}

/**
 * Registers the templates a definition names as `template:<name>`, from
 * templates/<name>.html and templates/<name>.schema.json beside it, and
 * returns the definition with their ids. The schema describes the data a
 * composition passes to the template and needs at least one property.
 */
export async function resolveTemplates(definition, directory, register) {
  const resolved = structuredClone(definition);
  const ids = new Map();
  for (const step of Object.values(resolved.steps)) {
    const reference = step.with?.template_id;
    if (typeof reference !== "string" || !reference.startsWith("template:")) continue;
    const name = reference.slice("template:".length);
    if (!ids.has(name)) {
      const html = await readFile(path.join(directory, "templates", `${name}.html`), "utf8");
      const schema = JSON.parse(
        await readFile(path.join(directory, "templates", `${name}.schema.json`), "utf8"),
      );
      ids.set(name, await register({ name, html, data_schema: schema }));
    }
    step.with.template_id = ids.get(name);
  }
  return resolved;
}

/** Finds the pipeline by name, or creates it, and returns the version for the definition. */
export async function pipelineVersion(request, name, definition, log) {
  const pipelines = await pages(request, "/api/v1/pipelines", "pipelines");
  const existing = pipelines.find((candidate) => candidate.name === name);
  if (!existing) {
    const { data } = await request("POST", "/api/v1/pipelines", { name, definition });
    log(`created pipeline ${name} ${data.id} version ${data.latest_version.version}`);
    return { pipelineId: data.id, version: data.latest_version.version };
  }
  const { status, data } = await request(
    "POST",
    `/api/v1/pipelines/${existing.id}/versions`,
    definition,
  );
  log(`${status === 201 ? "created" : "reusing"} ${name} version ${data.version}`);
  return { pipelineId: existing.id, version: data.version };
}

async function decideReviews(request, runs, mode, decided, log) {
  if (mode === "wait") return;
  for (const run of runs) {
    if (TERMINAL_RUN.has(run.status)) continue;
    const reviews = await pages(
      request,
      `/api/v1/pipeline-reviews?status=pending&run_id=${run.id}`,
      "reviews",
    );
    for (const review of reviews) {
      if (decided.has(review.id)) continue;
      const body =
        mode === "approve"
          ? { decision: "approved" }
          : { decision: "rejected", reason: "Example run" };
      await request("POST", `/api/v1/pipeline-reviews/${review.id}/decision`, body).catch(
        (error) => {
          if (error.status !== 409) throw error;
        },
      );
      decided.add(review.id);
      log(
        `${run.external_id}: ${mode === "approve" ? "approved" : "rejected"} review ${review.step_key ?? review.id}`,
      );
    }
  }
}

function describe(run) {
  const counts = {};
  for (const step of run.steps ?? []) counts[step.status] = (counts[step.status] ?? 0) + 1;
  return `${run.external_id}: ${run.status} ${Object.entries(counts)
    .map(([status, count]) => `${status}=${count}`)
    .join(" ")}`;
}

async function waitForRuns(request, groupId, reviewMode, log) {
  const deadline = Date.now() + TIMEOUT_MS;
  const decided = new Set();
  for (;;) {
    const listed = await pages(request, `/api/v1/pipeline-runs?group_id=${groupId}`, "runs");
    const runs = [];
    for (const run of listed)
      runs.push((await request("GET", `/api/v1/pipeline-runs/${run.id}`)).data);
    await decideReviews(request, runs, reviewMode, decided, log);
    const waiting = runs.filter((run) => !TERMINAL_RUN.has(run.status));
    log(runs.map(describe).join("\n"));
    if (waiting.length === 0) return runs;
    if (Date.now() > deadline)
      throw new Error(`${waiting.length} runs still running after three hours`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function collectRun(api, run, directory, log) {
  await mkdir(path.join(directory, "outputs"), { recursive: true });
  await writeFile(path.join(directory, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  const media = [];
  for (const step of run.steps) {
    if (step.status === "pending" || step.status === "ready") continue;
    const outputs = await pages(
      api.request,
      `/api/v1/pipeline-runs/${run.id}/outputs/${step.namespace}`,
      "outputs",
    ).catch((error) => {
      if (error.status === 404) return [];
      throw error;
    });
    await writeFile(
      path.join(directory, "outputs", `${step.namespace}.json`),
      `${JSON.stringify({ step_key: step.step_key, type: step.type, status: step.status, error: step.error, outputs }, null, 2)}\n`,
    );
    for (const output of outputs) media.push(...mediaOf(step.namespace, output.output?.metadata));
  }
  if (media.length > 0) await mkdir(path.join(directory, "media"), { recursive: true });
  const saved = [];
  for (const file of media) {
    const target = path.join(directory, "media", `${file.name}.mp4`);
    if (!(await stat(target).catch(() => null))) {
      try {
        await api.download(file.url, target);
      } catch (error) {
        log(`${run.external_id}: ${file.name}: ${error.message}`);
        continue;
      }
    }
    saved.push({ ...file, path: target });
  }
  const artifacts = await pages(
    api.request,
    `/api/v1/pipeline-runs/${run.id}/artifacts`,
    "artifacts",
  ).catch(() => []);
  if (artifacts.length > 0) await mkdir(path.join(directory, "artifacts"), { recursive: true });
  for (const artifact of artifacts) {
    const target = path.join(directory, "artifacts", `${artifact.namespace}-${artifact.name}`);
    if (!(await stat(target).catch(() => null)))
      await api.download(artifact.url, target).catch(() => {});
  }
  return {
    media: saved,
    artifacts: artifacts.map((artifact) => `${artifact.namespace}-${artifact.name}`),
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      items: { type: "string" },
      review: { type: "string" },
      group: { type: "string" },
      files: { type: "string" },
      fresh: { type: "boolean", default: false },
      out: { type: "string" },
    },
  });
  const slug = positionals[0];
  if (!slug) throw new Error("Give the example's slug, for example social-clips.");
  const directory = path.join(EXAMPLES_DIR, slug);
  const definition = JSON.parse(await readFile(path.join(directory, "pipeline.json"), "utf8"));
  const sources = JSON.parse(await readFile(path.join(directory, "sources.json"), "utf8"));
  const config = JSON.parse(
    await readFile(path.join(directory, "example.json"), "utf8").catch(() => "{}"),
  );
  const only = values.items ? values.items.split(",").filter(Boolean) : [];
  const example = exampleConfig(slug, sources, config, only);
  const reviewMode = values.review ?? example.review;
  const api = client(process.env);
  const log = (message) => process.stderr.write(`${message}\n`);

  let groupId = values.group;
  let pipelineInfo = null;
  if (!groupId) {
    const files = values.files ? JSON.parse(await readFile(values.files, "utf8")) : undefined;
    const inputs = sourceRuns(slug, example.items, files);
    const resolved = await resolveTemplates(definition, directory, async (template) => {
      const { status, data } = await api.request("POST", "/api/v1/pipelines/templates", {
        ...template,
        name: `${slug}-${template.name}-${createHash("sha256")
          .update(JSON.stringify([template.html, template.data_schema]))
          .digest("hex")
          .slice(0, 8)}`,
      });
      log(`${status === 201 ? "registered" : "reusing"} template ${data.name} ${data.id}`);
      return data.id;
    });
    pipelineInfo = await pipelineVersion(api.request, example.name, resolved, log);
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          pipelineInfo.pipelineId,
          pipelineInfo.version,
          inputs.map(({ external_id, file_id }) =>
            file_id ? [external_id, file_id] : external_id,
          ),
          values.fresh ? Date.now() : null,
        ]),
      )
      .digest("hex");
    const { data } = await api.request(
      "POST",
      "/api/v1/pipeline-groups",
      {
        pipeline_id: pipelineInfo.pipelineId,
        version: pipelineInfo.version,
        runs: inputs,
        close: true,
        max_in_flight: example.maxInFlight,
        metadata: { example: slug },
      },
      { "Idempotency-Key": `example:${slug}:${key}` },
    );
    groupId = data.id;
    log(`group ${groupId}`);
  }
  const runs = await waitForRuns(api.request, groupId, reviewMode, log);
  const out = path.join(values.out ?? runsDirectory(), slug, groupId);
  await mkdir(out, { recursive: true });
  const sourceCache = cacheDirectory();
  const results = [];
  for (const run of runs) {
    const item = sources.items.find((candidate) => candidate.id === run.external_id);
    const collected = await collectRun(api, run, path.join(out, run.external_id ?? run.id), log);
    results.push({
      id: run.external_id,
      run_id: run.id,
      file_id: run.file_id,
      status: run.status,
      error: run.error,
      source: item
        ? {
            title: item.title,
            duration_ms: item.duration_ms,
            download_url: item.download_url,
            cached_path: cachedPath(item, sourceCache),
          }
        : null,
      steps: run.steps.map((step) => ({
        step_key: step.step_key,
        type: step.type,
        status: step.status,
        error: step.error,
        seconds:
          step.picked_up_at && step.completed_at
            ? (Date.parse(step.completed_at) - Date.parse(step.picked_up_at)) / 1000
            : null,
      })),
      ...collected,
    });
  }
  const { data: report } = await api.request("GET", `/api/v1/pipeline-groups/${groupId}/report`);
  const pipelineId = pipelineInfo?.pipelineId ?? runs[0]?.pipeline_id ?? null;
  const version = report.pipeline_version ?? runs[0]?.pipeline_version ?? null;
  const summary = {
    slug,
    group_id: groupId,
    pipeline_id: pipelineId,
    pipeline_version: version,
    definition: await pipelineDefinition(api.request, pipelineId, version),
    collected_at: new Date().toISOString(),
    report,
    runs: results,
  };
  await writeFile(path.join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${out}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
