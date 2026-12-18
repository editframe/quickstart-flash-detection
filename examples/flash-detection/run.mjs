import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { client, pages, pipelineVersion } from "../scripts/run-example.mjs";
import { compileFlashReport } from "./compile.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const terminal = new Set(["succeeded", "failed", "filtered", "cancelled"]);
const pollMs = 2000;
const timeoutMs = 3 * 60 * 60 * 1000;

async function main() {
  const {
    positionals: [fileId],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: { concurrency: { type: "string" } },
  });
  if (!uuid.test(fileId ?? "")) {
    throw new Error("Pass the file ID of an uploaded SDR MP4 as the first argument.");
  }
  const endpointId = process.env.EDITFRAME_FLASH_ENDPOINT_ID;
  const definition = JSON.parse(await readFile(new URL("pipeline.json", import.meta.url), "utf8"));
  const scan = definition.steps.scan;
  if (!uuid.test(endpointId ?? "") || endpointId === scan.with.endpoint_id) {
    throw new Error("Set EDITFRAME_FLASH_ENDPOINT_ID to your registered worker's endpoint ID.");
  }
  const concurrency = Number(values.concurrency ?? scan.with.max_concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 1024) {
    throw new Error("Set --concurrency to an integer between 1 and 1024.");
  }
  scan.with.endpoint_id = endpointId;
  scan.with.max_concurrency = concurrency;
  const { request } = client(process.env);
  const log = (message) => process.stderr.write(`${message}\n`);
  const fileRoute = `/api/v1/files/${fileId}`;
  let { data: file } = await request("GET", fileRoute);
  if (file.status === "processing") log("Waiting for Editframe to index the uploaded video.");
  const uploadDeadline = Date.now() + timeoutMs;
  while (file.status === "processing") {
    if (Date.now() > uploadDeadline)
      throw new Error("The upload is still processing after three hours.");
    await setTimeout(pollMs);
    ({ data: file } = await request("GET", fileRoute));
  }
  const tracks = file.tracks ?? [];
  const durationMs = Math.max(0, ...tracks.map(({ duration_ms }) => duration_ms));
  const videoDurationMs = tracks
    .toSorted((left, right) => left.track_id - right.track_id)
    .find(({ type }) => type === "video")?.duration_ms;
  if (file.status !== "ready" || file.source_url || !videoDurationMs) {
    throw new Error("Pass the ID of a ready Editframe video upload.");
  }
  const { pipelineId, version } = await pipelineVersion(
    request,
    "Flashing content detection",
    definition,
    log,
  );
  const { data: created } = await request("POST", "/api/v1/pipeline-runs", {
    pipeline_id: pipelineId,
    version,
    file_id: fileId,
  });
  log(`Waiting for run ${created.id}`);
  let run = created;
  const deadline = Date.now() + timeoutMs;
  while (!terminal.has(run.status)) {
    if (Date.now() > deadline) throw new Error(`Run ${run.id} did not finish within three hours.`);
    await setTimeout(pollMs);
    ({ data: run } = await request("GET", `/api/v1/pipeline-runs/${created.id}`));
  }
  const outputs = await pages(request, `/api/v1/pipeline-runs/${run.id}/outputs/scan`, "outputs");
  const report = compileFlashReport({
    durationMs,
    videoDurationMs,
    runStatus: run.status,
    outputs,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.status === "incomplete") {
    log(run.error?.message ?? "The scan did not return complete coverage.");
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
