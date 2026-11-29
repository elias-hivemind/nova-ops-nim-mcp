// Tests for index.js processToolCall dispatch: result shapes, structured
// errors, and the missing-key path through the real client. HTTP is never
// touched here — clients are injected or the key is absent.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { tools, processToolCall } = require("../index");
const { createNimClient, NimError } = require("../nim-client");

test("tool schemas are unchanged in structure (names, properties, required)", () => {
  assert.equal(tools.length, 2);
  const [image, video] = tools;
  assert.equal(image.name, "nim_generate_image");
  assert.deepEqual(Object.keys(image.input_schema.properties).sort(), ["model", "prompt"]);
  assert.deepEqual(image.input_schema.properties.model.enum, ["flux-pro", "flux-realism"]);
  assert.deepEqual(image.input_schema.required, ["prompt"]);
  assert.equal(video.name, "nim_generate_video");
  assert.deepEqual(Object.keys(video.input_schema.properties).sort(), [
    "duration",
    "image_url",
    "motion_style",
  ]);
  assert.deepEqual(video.input_schema.properties.motion_style.enum, [
    "walking",
    "dancing",
    "sitting",
    "turning",
  ]);
  assert.deepEqual(video.input_schema.required, ["image_url", "duration", "motion_style"]);
});

test("unknown tool returns a structured error", async () => {
  const out = await processToolCall("nim_do_something_else", {});
  assert.equal(out.status, "error");
  assert.equal(out.error_code, "unknown_tool");
});

test("image success: base64 result, no placeholder URL anywhere", async () => {
  const fakeClient = {
    generateImage: async ({ prompt, model }) => {
      assert.equal(prompt, "a crown");
      assert.equal(model, "flux-pro");
      return {
        base64: "aGVsbG8=",
        seed: 11,
        finishReason: "SUCCESS",
        modelId: "black-forest-labs/flux.1-dev",
      };
    },
  };
  const out = await processToolCall(
    "nim_generate_image",
    { prompt: "a crown" },
    { client: fakeClient }
  );
  assert.equal(out.status, "success");
  assert.equal(out.image_base64, "aGVsbG8=");
  assert.equal(out.mime_type, "image/jpeg");
  assert.equal(out.model, "black-forest-labs/flux.1-dev");
  assert.ok(!("image_url" in out), "must not return an image_url field");
  assert.ok(!JSON.stringify(out).includes("placeholder"), "must not contain placeholder URLs");
});

test("video success: base64 MP4 result with real duration metadata", async () => {
  const fakeClient = {
    generateVideo: async () => ({
      base64: "bXA0",
      modelId: "nvidia/cosmos3-nano",
      frames: 120,
      fps: 24,
      durationSeconds: 5,
      requestedDurationSeconds: 5,
      clamped: false,
    }),
  };
  const out = await processToolCall(
    "nim_generate_video",
    { image_url: "https://example.com/a.png", duration: 5, motion_style: "walking" },
    { client: fakeClient }
  );
  assert.equal(out.status, "success");
  assert.equal(out.video_base64, "bXA0");
  assert.equal(out.mime_type, "video/mp4");
  assert.equal(out.duration_seconds, 5);
  assert.ok(!("video_url" in out), "must not return a video_url field");
  assert.ok(!("note" in out), "no clamp note when nothing was clamped");
});

test("video clamped: the note states the real generated duration", async () => {
  const fakeClient = {
    generateVideo: async () => ({
      base64: "bXA0",
      modelId: "nvidia/cosmos3-nano",
      frames: 197,
      fps: 24,
      durationSeconds: 197 / 24,
      requestedDurationSeconds: 30,
      clamped: true,
    }),
  };
  const out = await processToolCall(
    "nim_generate_video",
    { image_url: "https://example.com/a.png", duration: 30, motion_style: "turning" },
    { client: fakeClient }
  );
  assert.equal(out.status, "success");
  assert.equal(out.duration_seconds, 8.2);
  assert.equal(out.requested_duration_seconds, 30);
  assert.match(out.note, /clamped to 197 frames/);
});

test("provider failure surfaces as a structured tool error", async () => {
  const fakeClient = {
    generateImage: async () => {
      throw new NimError("provider_error", "NVIDIA API error (HTTP 503): overloaded", {
        httpStatus: 503,
      });
    },
  };
  const out = await processToolCall(
    "nim_generate_image",
    { prompt: "x" },
    { client: fakeClient }
  );
  assert.equal(out.status, "error");
  assert.equal(out.error_code, "provider_error");
  assert.equal(out.http_status, 503);
  assert.match(out.message, /503/);
});

test("missing NVIDIA_API_KEY: actionable error, not a crash", async () => {
  const saved = process.env.NVIDIA_API_KEY;
  delete process.env.NVIDIA_API_KEY;
  try {
    const out = await processToolCall("nim_generate_image", { prompt: "x" });
    assert.equal(out.status, "error");
    assert.equal(out.error_code, "missing_api_key");
    assert.match(out.message, /NVIDIA_API_KEY/);
    assert.match(out.message, /build\.nvidia\.com/);
  } finally {
    if (saved !== undefined) process.env.NVIDIA_API_KEY = saved;
  }
});

test("missing key via injected real client behaves the same", async () => {
  const realClient = createNimClient({
    apiKey: undefined,
    fetchImpl: async () => {
      throw new Error("must not be called");
    },
  });
  const out = await processToolCall(
    "nim_generate_video",
    { image_url: "https://example.com/a.png", duration: 30, motion_style: "sitting" },
    { client: realClient }
  );
  assert.equal(out.status, "error");
  assert.equal(out.error_code, "missing_api_key");
});
