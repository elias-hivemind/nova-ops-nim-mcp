// Tests for nim-client.js — all HTTP is mocked; no live NVIDIA call is made.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createNimClient, NimError } = require("../nim-client");

function jsonResponse(status, obj, headers = {}) {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => {
        const key = Object.keys(headers).find(
          (k) => k.toLowerCase() === String(name).toLowerCase()
        );
        return key === undefined ? null : headers[key];
      },
    },
    text: async () => text,
  };
}

// Records calls; handler(call) returns the fake response (or throws).
function mockFetch(handler) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const call = { url, init };
    calls.push(call);
    return handler(call, calls.length);
  };
  impl.calls = calls;
  return impl;
}

function clientWith(fetchImpl, extra = {}) {
  return createNimClient({ apiKey: "nvapi-test-key", fetchImpl, ...extra });
}

async function assertNimError(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof NimError, `expected NimError, got ${err}`);
    assert.equal(err.code, code);
    return true;
  });
}

test("image success: flux-pro posts NVIDIA's documented payload to flux.1-dev", async () => {
  const fetchImpl = mockFetch(async () =>
    jsonResponse(200, {
      artifacts: [{ base64: "aGVsbG8=", finishReason: "SUCCESS", seed: 42 }],
    })
  );
  const client = clientWith(fetchImpl);
  const result = await client.generateImage({ prompt: "a red crown on black velvet" });

  assert.equal(result.base64, "aGVsbG8=");
  assert.equal(result.seed, 42);
  assert.equal(result.finishReason, "SUCCESS");
  assert.equal(result.modelId, "black-forest-labs/flux.1-dev");

  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer nvapi-test-key");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), {
    prompt: "a red crown on black velvet",
    mode: "base",
    seed: 0,
    steps: 50,
  });
});

test("image success: flux-realism posts to flux.1-schnell with 4 steps", async () => {
  const fetchImpl = mockFetch(async () =>
    jsonResponse(200, {
      artifacts: [{ base64: "cXVpY2s=", finishReason: "SUCCESS", seed: 7 }],
    })
  );
  const client = clientWith(fetchImpl);
  const result = await client.generateImage({ prompt: "portrait", model: "flux-realism" });

  assert.equal(result.modelId, "black-forest-labs/flux.1-schnell");
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-schnell");
  assert.deepEqual(JSON.parse(init.body), { prompt: "portrait", seed: 0, steps: 4 });
});

test("missing API key: clear error, no HTTP call is made", async () => {
  const fetchImpl = mockFetch(async () => {
    throw new Error("fetch must not be called without a key");
  });
  const client = createNimClient({ apiKey: "", fetchImpl });
  await assertNimError(client.generateImage({ prompt: "x" }), "missing_api_key");
  await assertNimError(
    client.generateVideo({
      imageUrl: "https://example.com/a.png",
      durationSeconds: 5,
      motionStyle: "walking",
    }),
    "missing_api_key"
  );
  assert.equal(fetchImpl.calls.length, 0);
});

test("provider error: HTTP 401 surfaces status and provider message", async () => {
  const fetchImpl = mockFetch(async () =>
    jsonResponse(401, { detail: "Authentication failed: invalid API key" })
  );
  const client = clientWith(fetchImpl);
  await assert.rejects(client.generateImage({ prompt: "x" }), (err) => {
    assert.equal(err.code, "provider_error");
    assert.equal(err.httpStatus, 401);
    assert.match(err.message, /401/);
    assert.match(err.message, /Authentication failed/);
    return true;
  });
});

test("provider error: Cosmos 422 error object shape is surfaced", async () => {
  const fetchImpl = mockFetch(async () =>
    jsonResponse(422, {
      error: { message: "Request refused under the model's safety guidelines", type: "invalid_request", code: 422 },
    })
  );
  const client = clientWith(fetchImpl);
  await assert.rejects(
    client.generateVideo({
      imageUrl: "https://example.com/a.png",
      durationSeconds: 5,
      motionStyle: "walking",
    }),
    (err) => {
      assert.equal(err.code, "provider_error");
      assert.equal(err.httpStatus, 422);
      assert.match(err.message, /safety guidelines/);
      return true;
    }
  );
});

test("timeout: a hung request is aborted and reported as timeout", async () => {
  const fetchImpl = mockFetch(
    async (call) =>
      new Promise((_, reject) => {
        call.init.signal.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      })
  );
  const client = clientWith(fetchImpl, { imageTimeoutMs: 25 });
  await assertNimError(client.generateImage({ prompt: "x" }), "timeout");
});

test("network error: a thrown fetch is reported as network_error", async () => {
  const fetchImpl = mockFetch(async () => {
    throw new TypeError("fetch failed");
  });
  const client = clientWith(fetchImpl);
  await assertNimError(client.generateImage({ prompt: "x" }), "network_error");
});

test("malformed response: non-JSON 200 body", async () => {
  const fetchImpl = mockFetch(async () => jsonResponse(200, "<html>not json</html>"));
  const client = clientWith(fetchImpl);
  await assertNimError(client.generateImage({ prompt: "x" }), "malformed_response");
});

test("malformed response: JSON without artifacts", async () => {
  const fetchImpl = mockFetch(async () => jsonResponse(200, { unexpected: true }));
  const client = clientWith(fetchImpl);
  await assertNimError(client.generateImage({ prompt: "x" }), "malformed_response");
});

test("content filtered: finishReason CONTENT_FILTERED is a distinct error", async () => {
  const fetchImpl = mockFetch(async () =>
    jsonResponse(200, {
      artifacts: [{ base64: "", finishReason: "CONTENT_FILTERED", seed: 0 }],
    })
  );
  const client = clientWith(fetchImpl);
  await assertNimError(client.generateImage({ prompt: "x" }), "content_filtered");
});

test("video success: image2video payload, URL passthrough, frame math", async () => {
  const fetchImpl = mockFetch(async () =>
    jsonResponse(200, { b64_video: "bXA0", b64_image: null, action: null })
  );
  const client = clientWith(fetchImpl);
  const result = await client.generateVideo({
    imageUrl: "https://example.com/start.png",
    durationSeconds: 5,
    motionStyle: "walking",
  });

  assert.equal(result.base64, "bXA0");
  assert.equal(result.modelId, "nvidia/cosmos3-nano");
  assert.equal(result.frames, 120);
  assert.equal(result.durationSeconds, 5);
  assert.equal(result.clamped, false);

  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, "https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano");
  const body = JSON.parse(init.body);
  assert.equal(body.model_mode, "image2video");
  assert.equal(body.input_reference, "https://example.com/start.png");
  assert.equal(body.num_frames, 120);
  assert.equal(body.fps, 24);
  assert.equal(body.resolution, "720");
  assert.match(body.prompt, /walks/);
});

test("video duration clamp: 30s requested -> 197 frames, flagged as clamped", async () => {
  const fetchImpl = mockFetch(async () => jsonResponse(200, { b64_video: "bXA0" }));
  const client = clientWith(fetchImpl);
  const result = await client.generateVideo({
    imageUrl: "https://example.com/start.png",
    durationSeconds: 30,
    motionStyle: "dancing",
  });
  assert.equal(result.frames, 197);
  assert.equal(result.clamped, true);
  assert.ok(result.durationSeconds < 8.3 && result.durationSeconds > 8.1);
  assert.equal(result.requestedDurationSeconds, 30);
});

test("video invalid input: bad URL, bad style, bad duration", async () => {
  const client = clientWith(mockFetch(async () => jsonResponse(200, { b64_video: "eA==" })));
  await assertNimError(
    client.generateVideo({ imageUrl: "not a url", durationSeconds: 5, motionStyle: "walking" }),
    "invalid_input"
  );
  await assertNimError(
    client.generateVideo({
      imageUrl: "https://example.com/a.png",
      durationSeconds: 5,
      motionStyle: "flying",
    }),
    "invalid_input"
  );
  await assertNimError(
    client.generateVideo({
      imageUrl: "https://example.com/a.png",
      durationSeconds: -3,
      motionStyle: "walking",
    }),
    "invalid_input"
  );
});

test("async path: 202 + NVCF-REQID is polled until the result arrives", async () => {
  const fetchImpl = mockFetch(async (call, n) => {
    if (n === 1) return jsonResponse(202, "", { "NVCF-REQID": "req-123" });
    if (n === 2) return jsonResponse(202, { status: "running" });
    return jsonResponse(200, {
      artifacts: [{ base64: "cG9sbGVk", finishReason: "SUCCESS", seed: 3 }],
    });
  });
  const client = clientWith(fetchImpl, { pollIntervalMs: 1 });
  const result = await client.generateImage({ prompt: "async please" });

  assert.equal(result.base64, "cG9sbGVk");
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(
    fetchImpl.calls[1].url,
    "https://api.nvcf.nvidia.com/v2/nvcf/pexec/status/req-123"
  );
  assert.equal(fetchImpl.calls[1].init.method, "GET");
  assert.equal(fetchImpl.calls[1].init.headers.Authorization, "Bearer nvapi-test-key");
});
