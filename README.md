# Screen video for flashing content

Run an accessibility check for flashing content and review a static report of potential flash risks.

[Walkthrough](GUIDE.md) · [Interactive guide](https://editframe.com/docs/guides/pipelines/flash-detection)

## Quick start

Use Node.js 24 and npm. You need an Editframe organization with [Pipelines enabled](https://editframe.com/factory#contact). Hosted processing can incur charges.

```bash
git clone https://github.com/editframe/quickstart-flash-detection.git
cd quickstart-flash-detection
```

Set `EDITFRAME_TOKEN` in your terminal to the organization’s API key from the [Developers dashboard](https://editframe.com/resource/developers). Keep it out of browser code and Git.

[Register and start the worker](GUIDE.md#run-it) on a Docker host with a public HTTPS endpoint. Set `EDITFRAME_FLASH_ENDPOINT_ID` to the returned endpoint `id`. Keep the signing secret on the worker.

Upload a seekable SDR MP4 and set `FILE_ID` to the returned `file.id`.

```bash
npm exec --package=@editframe/cli -- editframe pipelines upload ./sample.mp4 --json
```
```bash
node examples/flash-detection/run.mjs "$FILE_ID" > report.json
```

[Check the report](GUIDE.md#read-the-report) for incomplete coverage and flagged ranges before playing the source. The scan alone cannot establish accessibility compliance.

## Adapt with a coding agent

> Read GUIDE.md and the [Editframe pipeline skill](https://github.com/editframe/skills/tree/main/editframe-pipelines). Adapt this example to my inputs. Show me how to verify the result. Ask before uploading media or starting a paid run.
