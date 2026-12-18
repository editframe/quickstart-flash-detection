import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const {
  positionals: [output],
  values,
} = parseArgs({
  allowPositionals: true,
  options: { control: { type: "boolean" } },
});
if (!output) throw new Error("Pass a local output path for the generated test MP4.");

// Generate the input locally for automated scans. The demo only publishes the report.
const source = "color=c=0x7f7f7f:size=640x360:rate=30:duration=66";
const filters = values.control
  ? []
  : [
      "drawbox=x=48:y=48:w=256:h=144:c=white:t=fill:enable='between(t,9.6,10.6)*lt(mod(t-9.6,0.166667),0.083334)'",
      "drawbox=x=336:y=144:w=192:h=108:c=red:t=fill:enable='between(t,33.2,34.2)*lt(mod(t-33.2,0.166667),0.083334)'",
    ];
const result = spawnSync(
  "ffmpeg",
  [
    "-hide_banner",
    "-loglevel",
    "error",
    "-n",
    "-f",
    "lavfi",
    "-i",
    [source, ...filters].join(","),
    "-an",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "30",
    "-keyint_min",
    "30",
    "-bf",
    "0",
    "-sc_threshold",
    "0",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "iec61966-2-1",
    "-movflags",
    "+faststart",
    resolve(output),
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exitCode = result.status ?? 1;
