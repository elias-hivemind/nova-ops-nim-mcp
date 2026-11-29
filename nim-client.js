// nim-client.js — client for NVIDIA's hosted NIM APIs (build.nvidia.com catalog).
//
// Endpoint and payload shapes are taken from NVIDIA's published API
// references (checked 2026-11-29):
//
//   Image — FLUX.1 genai endpoints (synchronous):
//     POST https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev
//       body  { prompt, mode: "base", seed, steps }
//     POST https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-schnell
//       body  { prompt, seed, steps }
//       reply { artifacts: [{ base64, finishReason, seed }] }
//       finishReason is "SUCCESS", "ERROR", or "CONTENT_FILTERED".
//       The generated image comes back as base64 JPEG in artifacts[0].base64.
//       NVIDIA does not return a hosted URL for the image.
//
//   Video — Cosmos 3 Nano (synchronous, image-to-video):
//     POST https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano
//       body  { model_mode: "image2video", prompt, input_reference,
//               num_frames, fps, resolution }
//       `input_reference` accepts a public HTTP(S) URL, a base64 string,
//       or a base64 data URI. `prompt` is required even for image2video.
//       reply { b64_video, b64_image, action } — the MP4 is base64 in
//       b64_video. Errors use { error: { message, type, code } } (e.g. 422).
//       At the 720p tier num_frames must be 25–197 at 24 fps, so one call
//       produces at most ~8.2 seconds of video.
//
//   Async fallback — any hosted endpoint may answer 202 Accepted with an
//   NVCF-REQID header instead of a result. The result is then polled from
//     GET https://api.nvcf.nvidia.com/v2/nvcf/pexec/status/{requestId}
//   (202 = still running, 200 = finished, body is the result payload).
//
// Auth is `Authorization: Bearer <NVIDIA_API_KEY>` on every request.
// The key is read from the environment by the caller (index.js) and is
// never logged or embedded in any error message by this module.

const GENAI_BASE = "https://ai.api.nvidia.com/v1/genai";
const COSMOS_URL = "https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano";
const NVCF_STATUS_BASE = "https://api.nvcf.nvidia.com/v2/nvcf/pexec/status";

const VIDEO_MODEL_ID = "nvidia/cosmos3-nano";
const VIDEO_FPS = 24;
const VIDEO_MIN_FRAMES = 25; // documented minimum at the 720p tier
const VIDEO_MAX_FRAMES = 197; // documented maximum at the 720p tier

// Public model selectors of nim_generate_image -> hosted FLUX.1 endpoints.
// Request bodies mirror NVIDIA's documented example payloads for each model.
const IMAGE_MODELS = {
  "flux-pro": {
    modelId: "black-forest-labs/flux.1-dev",
    url: `${GENAI_BASE}/black-forest-labs/flux.1-dev`,
    buildBody: (prompt) => ({ prompt, mode: "base", seed: 0, steps: 50 }),
  },
  "flux-realism": {
    modelId: "black-forest-labs/flux.1-schnell",
    url: `${GENAI_BASE}/black-forest-labs/flux.1-schnell`,
    buildBody: (prompt) => ({ prompt, seed: 0, steps: 4 }),
  },
};

// nim_generate_video takes a motion_style, but Cosmos is prompt-driven:
// the style is translated into the text prompt the endpoint requires.
// It is a prompt cue, not an animation rig — see README "Honest limits".
const MOTION_PROMPTS = {
  walking: "The subject in the image walks with natural, realistic motion.",
  dancing: "The subject in the image dances with natural, rhythmic motion.",
  sitting: "The subject in the image sits down with natural, realistic motion.",
  turning: "The subject in the image turns around with natural, realistic motion.",
};

class NimError extends Error {
  constructor(code, message, extras = {}) {
    super(message);
    this.name = "NimError";
    this.code = code; // missing_api_key | invalid_input | provider_error |
    // content_filtered | timeout | network_error | malformed_response
    if (extras.httpStatus !== undefined) this.httpStatus = extras.httpStatus;
    if (extras.providerMessage !== undefined) this.providerMessage = extras.providerMessage;
  }
}

function extractProviderMessage(text) {
  if (!text) return null;
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object") {
      if (body.error && typeof body.error.message === "string") return body.error.message;
      if (typeof body.detail === "string") return body.detail;
      if (Array.isArray(body.detail) && body.detail.length && typeof body.detail[0].msg === "string") {
        return body.detail[0].msg;
      }
      if (typeof body.message === "string") return body.message;
      if (typeof body.title === "string") return body.title;
    }
  } catch {
    // not JSON — fall through to the raw text
  }
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, 300) : null;
}

function createNimClient(options = {}) {
  const apiKey = options.apiKey;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const imageTimeoutMs = options.imageTimeoutMs ?? 180_000;
  const videoTimeoutMs = options.videoTimeoutMs ?? 900_000;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const sleepImpl =
    options.sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  function requireApiKey() {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
      throw new NimError(
        "missing_api_key",
        "NVIDIA_API_KEY is not set. Create an API key at https://build.nvidia.com, " +
          "set it in the NVIDIA_API_KEY environment variable, and restart the server."
      );
    }
  }

  async function fetchWithTimeout(url, init, ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (err && (err.name === "AbortError" || err.code === "ABORT_ERR")) {
        throw new NimError(
          "timeout",
          `NVIDIA API request timed out after ${Math.round(ms / 1000)}s (${url}).`
        );
      }
      throw new NimError(
        "network_error",
        `Network error calling the NVIDIA API (${url}): ${err && err.message ? err.message : String(err)}`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // POST JSON to a hosted endpoint; follows the NVCF 202 + poll contract
  // if the endpoint answers asynchronously. Returns the parsed result body.
  async function requestJson(url, body, timeoutMs) {
    requireApiKey();
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());

    let response = await fetchWithTimeout(
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      remaining()
    );

    if (response.status === 202) {
      const requestId =
        response.headers && typeof response.headers.get === "function"
          ? response.headers.get("NVCF-REQID")
          : null;
      if (!requestId) {
        throw new NimError(
          "malformed_response",
          `NVIDIA API returned 202 Accepted without an NVCF-REQID header (${url}); the result cannot be polled.`
        );
      }
      const statusUrl = `${NVCF_STATUS_BASE}/${encodeURIComponent(requestId)}`;
      for (;;) {
        if (Date.now() >= deadline) {
          throw new NimError(
            "timeout",
            `NVIDIA API request ${requestId} did not finish within ${Math.round(timeoutMs / 1000)}s.`
          );
        }
        await sleepImpl(Math.min(pollIntervalMs, remaining()));
        response = await fetchWithTimeout(
          statusUrl,
          { method: "GET", headers },
          remaining()
        );
        if (response.status !== 202) break;
      }
    }

    const text = await response.text();
    if (!(response.status >= 200 && response.status < 300)) {
      const providerMessage = extractProviderMessage(text);
      throw new NimError(
        "provider_error",
        `NVIDIA API error (HTTP ${response.status}) from ${url}: ${providerMessage || "no message returned by the provider"}`,
        { httpStatus: response.status, providerMessage: providerMessage || undefined }
      );
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new NimError(
        "malformed_response",
        `NVIDIA API returned HTTP ${response.status} with a non-JSON body (${url}).`
      );
    }
  }

  async function generateImage({ prompt, model = "flux-pro" } = {}) {
    const profile = IMAGE_MODELS[model];
    if (!profile) {
      throw new NimError(
        "invalid_input",
        `Unknown model "${model}". Supported values: ${Object.keys(IMAGE_MODELS).join(", ")}.`
      );
    }
    if (typeof prompt !== "string" || prompt.trim() === "") {
      throw new NimError("invalid_input", "prompt is required and must be a non-empty string.");
    }
    const data = await requestJson(profile.url, profile.buildBody(prompt), imageTimeoutMs);
    const artifact = data && Array.isArray(data.artifacts) ? data.artifacts[0] : undefined;
    if (!artifact) {
      throw new NimError(
        "malformed_response",
        `NVIDIA API response for ${profile.modelId} did not contain artifacts[0].`
      );
    }
    if (artifact.finishReason === "CONTENT_FILTERED") {
      throw new NimError(
        "content_filtered",
        `The prompt was refused by the ${profile.modelId} content filter (finishReason: CONTENT_FILTERED).`
      );
    }
    if (artifact.finishReason === "ERROR") {
      throw new NimError(
        "provider_error",
        `Generation failed on ${profile.modelId} (finishReason: ERROR).`
      );
    }
    if (typeof artifact.base64 !== "string" || artifact.base64 === "") {
      throw new NimError(
        "malformed_response",
        `NVIDIA API response for ${profile.modelId} did not contain artifacts[0].base64.`
      );
    }
    return {
      base64: artifact.base64,
      seed: typeof artifact.seed === "number" ? artifact.seed : undefined,
      finishReason: artifact.finishReason,
      modelId: profile.modelId,
    };
  }

  async function generateVideo({ imageUrl, durationSeconds, motionStyle } = {}) {
    if (typeof imageUrl !== "string" || imageUrl.trim() === "") {
      throw new NimError("invalid_input", "image_url is required and must be a non-empty string.");
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(imageUrl);
    } catch {
      throw new NimError("invalid_input", `image_url is not a valid URL: ${imageUrl}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new NimError(
        "invalid_input",
        "image_url must be a public http(s) URL the NVIDIA service can fetch."
      );
    }
    if (
      typeof durationSeconds !== "number" ||
      !Number.isFinite(durationSeconds) ||
      durationSeconds <= 0
    ) {
      throw new NimError("invalid_input", "duration is required and must be a positive number of seconds.");
    }
    const prompt = MOTION_PROMPTS[motionStyle];
    if (!prompt) {
      throw new NimError(
        "invalid_input",
        `Unknown motion_style "${motionStyle}". Supported values: ${Object.keys(MOTION_PROMPTS).join(", ")}.`
      );
    }
    const requestedFrames = Math.round(durationSeconds * VIDEO_FPS);
    const frames = Math.min(VIDEO_MAX_FRAMES, Math.max(VIDEO_MIN_FRAMES, requestedFrames));
    const clamped = frames !== requestedFrames;
    const data = await requestJson(
      COSMOS_URL,
      {
        model_mode: "image2video",
        prompt,
        input_reference: imageUrl,
        num_frames: frames,
        fps: VIDEO_FPS,
        resolution: "720",
      },
      videoTimeoutMs
    );
    if (!data || typeof data.b64_video !== "string" || data.b64_video === "") {
      throw new NimError(
        "malformed_response",
        `NVIDIA API response for ${VIDEO_MODEL_ID} did not contain b64_video.`
      );
    }
    return {
      base64: data.b64_video,
      modelId: VIDEO_MODEL_ID,
      frames,
      fps: VIDEO_FPS,
      durationSeconds: frames / VIDEO_FPS,
      requestedDurationSeconds: durationSeconds,
      clamped,
    };
  }

  return { generateImage, generateVideo };
}

module.exports = {
  createNimClient,
  NimError,
  IMAGE_MODELS,
  MOTION_PROMPTS,
  VIDEO_MODEL_ID,
  VIDEO_FPS,
  VIDEO_MIN_FRAMES,
  VIDEO_MAX_FRAMES,
  COSMOS_URL,
};
