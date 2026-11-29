// nova-ops-nim-mcp/index.js
//
// MCP tool definitions + handler for image and video generation on
// NVIDIA's hosted NIM APIs. The handler calls the real backend via
// ./nim-client.js — see that file and the README for the endpoint
// contracts, configuration, and honest limits.
//
// Configuration: set NVIDIA_API_KEY in the environment (a key from
// https://build.nvidia.com). Optional: NIM_IMAGE_TIMEOUT_MS and
// NIM_VIDEO_TIMEOUT_MS override the per-call timeouts.

const { createNimClient, NimError } = require("./nim-client");

const tools = [
  {
    name: "nim_generate_image",
    description: "Generate an image using NVIDIA NIM (FLUX.1)",
    input_schema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Image generation prompt"
        },
        model: {
          type: "string",
          enum: ["flux-pro", "flux-realism"],
          default: "flux-pro"
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "nim_generate_video",
    description: "Convert image to video using NVIDIA NIM (Cosmos 3)",
    input_schema: {
      type: "object",
      properties: {
        image_url: {
          type: "string",
          description: "URL of image to convert to video"
        },
        duration: {
          type: "number",
          description: "Video duration in seconds (30-120)"
        },
        motion_style: {
          type: "string",
          enum: ["walking", "dancing", "sitting", "turning"],
          description: "Type of motion for avatar"
        }
      },
      required: ["image_url", "duration", "motion_style"]
    }
  }
];

function envTimeoutMs(name) {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function defaultClient() {
  return createNimClient({
    apiKey: process.env.NVIDIA_API_KEY,
    imageTimeoutMs: envTimeoutMs("NIM_IMAGE_TIMEOUT_MS"),
    videoTimeoutMs: envTimeoutMs("NIM_VIDEO_TIMEOUT_MS"),
  });
}

// deps.client may inject a preconfigured client (used by the tests).
async function processToolCall(toolName, toolInput, deps = {}) {
  const client = deps.client || defaultClient();
  try {
    if (toolName === "nim_generate_image") {
      const input = toolInput || {};
      const result = await client.generateImage({
        prompt: input.prompt,
        model: input.model || "flux-pro",
      });
      return {
        status: "success",
        message: `Generated image with prompt: "${input.prompt}" using ${result.modelId}`,
        model: result.modelId,
        // NVIDIA returns the image inline as base64 JPEG; it does not
        // provide a hosted URL for generated images.
        image_base64: result.base64,
        mime_type: "image/jpeg",
        seed: result.seed,
        finish_reason: result.finishReason,
      };
    }

    if (toolName === "nim_generate_video") {
      const input = toolInput || {};
      const result = await client.generateVideo({
        imageUrl: input.image_url,
        durationSeconds: input.duration,
        motionStyle: input.motion_style,
      });
      const out = {
        status: "success",
        message:
          `Generated ${result.durationSeconds.toFixed(1)}s video ` +
          `(${result.frames} frames at ${result.fps} fps) with ${input.motion_style} motion using ${result.modelId}`,
        model: result.modelId,
        // NVIDIA returns the video inline as base64 MP4; it does not
        // provide a hosted URL for generated videos.
        video_base64: result.base64,
        mime_type: "video/mp4",
        duration_seconds: Math.round(result.durationSeconds * 10) / 10,
        requested_duration_seconds: result.requestedDurationSeconds,
        frames: result.frames,
        fps: result.fps,
      };
      if (result.clamped) {
        out.note =
          `Requested ${result.requestedDurationSeconds}s, but the hosted Cosmos endpoint ` +
          `generates 25-197 frames per call at 24 fps (about 1-8.2s at 720p), so the ` +
          `request was clamped to ${result.frames} frames. The generated clip is ` +
          `${out.duration_seconds}s, not ${result.requestedDurationSeconds}s.`;
      }
      return out;
    }

    return { status: "error", error_code: "unknown_tool", message: `Unknown tool: ${toolName}` };
  } catch (err) {
    if (err instanceof NimError) {
      const out = { status: "error", error_code: err.code, message: err.message };
      if (err.httpStatus !== undefined) out.http_status = err.httpStatus;
      return out;
    }
    return {
      status: "error",
      error_code: "internal_error",
      message: `Unexpected error: ${err && err.message ? err.message : String(err)}`,
    };
  }
}

// Export for MCP
module.exports = { tools, processToolCall };
