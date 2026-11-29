# nova-ops-nim-mcp

An MCP (Model Context Protocol) tool module that gives AI clients two
media-generation tools backed by NVIDIA's hosted NIM APIs:
`nim_generate_image` (FLUX.1 text-to-image) and `nim_generate_video`
(Cosmos 3 image-to-video). Both tool schemas together cost ~198 tokens
per turn, measured — the schema structure is unchanged from the
original design; only the handler behind it is new.

## Status

The backend is implemented. `processToolCall` makes real calls to
NVIDIA's hosted APIs through `nim-client.js` — there are no stub
responses and no placeholder URLs anywhere in the code.

One honest caveat: the build machine for this release had no NVIDIA
API key, so no live end-to-end generation has been run yet. The full
test suite passes against mocked HTTP (success, provider errors,
timeouts, malformed responses, the async polling path, and the
missing-key path). The first live call with a real key is the
remaining verification step.

## Configuration

| Variable | Required | Purpose |
| --- | --- | --- |
| `NVIDIA_API_KEY` | yes | API key from [build.nvidia.com](https://build.nvidia.com). Sent as a Bearer token; never logged. If it is missing, tool calls return a `missing_api_key` error explaining how to set it — the server does not crash. |
| `NIM_IMAGE_TIMEOUT_MS` | no | Per-call timeout for image generation (default 180000). |
| `NIM_VIDEO_TIMEOUT_MS` | no | Per-call timeout for video generation, including any polling (default 900000). Video generation takes minutes; don't set this low. |

Requires Node.js 18 or newer (the client uses the built-in `fetch`).
There are no runtime dependencies.

## What each tool calls

### `nim_generate_image` — FLUX.1 on the genai endpoints

The `model` selector maps to a hosted FLUX.1 endpoint:

| Selector | NVIDIA model | Endpoint |
| --- | --- | --- |
| `flux-pro` (default) | `black-forest-labs/flux.1-dev` | `POST https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev` |
| `flux-realism` | `black-forest-labs/flux.1-schnell` | `POST https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-schnell` |

Request bodies mirror NVIDIA's documented example payloads
(`{prompt, mode: "base", seed: 0, steps: 50}` for dev;
`{prompt, seed: 0, steps: 4}` for schnell). The response is
`{artifacts: [{base64, finishReason, seed}]}`.

Success returns:

```json
{
  "status": "success",
  "model": "black-forest-labs/flux.1-dev",
  "image_base64": "<base64 JPEG>",
  "mime_type": "image/jpeg",
  "seed": 42,
  "finish_reason": "SUCCESS"
}
```

Note the shape: **NVIDIA returns the image inline as base64, not as a
URL**, so the tool returns `image_base64`. Callers decode it to get
the JPEG. (The selector names are kept from the original schema;
NVIDIA hosts no model literally named "Flux Pro" or "Flux Realism" —
the table above is the real mapping. FLUX.1-dev is NVIDIA's
highest-quality hosted FLUX.1; schnell is its fast, photoreal
distilled sibling.)

### `nim_generate_video` — Cosmos 3 Nano image-to-video

```
POST https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano
{
  "model_mode": "image2video",
  "prompt": "<translated from motion_style, see Limits>",
  "input_reference": "<the image_url, passed through>",
  "num_frames": 120,
  "fps": 24,
  "resolution": "720"
}
```

`input_reference` accepts a public HTTP(S) URL, so the tool's
`image_url` is passed straight through — the image must be reachable
by NVIDIA's service. The response carries the MP4 inline as base64 in
`b64_video`. Success returns `video_base64`, `mime_type: "video/mp4"`,
and the real `duration_seconds`, `frames`, and `fps`.

If a hosted endpoint ever answers `202 Accepted` with an
`NVCF-REQID` header instead of a result, the client polls
`https://api.nvcf.nvidia.com/v2/nvcf/pexec/status/{id}` until the
result is ready or the timeout hits. Callers don't see the difference.

## Errors

Tool calls never throw. Failures return a structured error:

```json
{ "status": "error", "error_code": "provider_error", "message": "...", "http_status": 401 }
```

`error_code` is one of: `missing_api_key`, `invalid_input`,
`provider_error` (the provider's HTTP status and message are
included), `content_filtered` (FLUX refused the prompt),
`timeout`, `network_error`, `malformed_response` (the provider
answered something unparseable or missing the media payload),
`unknown_tool`.

## Honest limits

- **Video length.** The hosted Cosmos endpoint generates 25–197
  frames per call at 24 fps at 720p — about 1 to 8.2 seconds. The
  tool schema still accepts the original `duration` range, but a
  request for 30s is clamped to 197 frames and the result says so:
  it carries `requested_duration_seconds`, the true
  `duration_seconds`, and a `note` explaining the clamp. Nothing
  pretends a 30-second video was generated.
- **`motion_style` is a prompt cue, not a rig.** Cosmos is a
  prompt-driven world model, so `walking` / `dancing` / `sitting` /
  `turning` are translated into the text prompt the endpoint
  requires (e.g. "The subject in the image walks with natural,
  realistic motion."). Expect plausible motion, not
  avatar-animation control.
- **Access depends on your key's entitlements.** Hosted endpoints
  are served per-account; if your key lacks access to a model (the
  Cosmos endpoints in particular have been entitlement-gated for
  some accounts), NVIDIA returns 401/403 and the tool surfaces that
  status and message verbatim.
- **Licensing.** FLUX.1-dev is distributed by Black Forest Labs
  under terms that restrict commercial use; check the model card
  before using generated images commercially.
- **Scope of this module.** As before, `index.js` exports the tool
  definitions and `processToolCall` for an MCP host to wire up; it
  is not a standalone stdio server.

## Tests

```
npm test
```

22 tests (Node's built-in runner, no dependencies) covering: both
image endpoints and their exact payloads, the video payload and
frame math, duration clamping, the NVCF 202-poll path, provider
errors (401 and the Cosmos 422 shape), timeout, network failure,
malformed responses, content filtering, input validation, the
missing-key path, and the dispatch result shapes. All HTTP is
mocked — the suite makes no live calls.

▶ Explainer video + post copy: [EXPLAINER.md](explainer/EXPLAINER.md)

## Part of the Nova Ops shelf

nova-ops-nim-mcp is one tool on the [Nova Ops](https://github.com/elias-hivemind)
shelf — local-first tools, verified working before they are trusted:

- **[Elias HiveMind](https://github.com/elias-hivemind/obsidian-elias-hivemind)** —
  an Obsidian plugin for offline summaries, tags, links, and digests.
  No API key, no account, no telemetry.
- **[release-gate](https://github.com/elias-hivemind/release-gate)** —
  a fail-closed release verifier: `seal` writes SHA256SUMS plus a
  hash-chained ledger; `verify` refuses on tamper, missing files, or
  stale seals.
