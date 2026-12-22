import test from "node:test";
import assert from "node:assert/strict";
import { FimClient } from "../out/client.js";
import { normalizeEndpoint } from "../out/util.js";
import { DEFAULT_STOP_STRINGS, DEFAULT_TEMPLATE } from "../out/templates.js";

const rawEndpoint = process.env.MORTAR_TEST_ENDPOINT;
const endpoint = rawEndpoint ? normalizeEndpoint(rawEndpoint) : "";
const model = process.env.MORTAR_TEST_MODEL ?? "";

// shared tiny FIM scenario: insert a function body. prefix ends with "def
// fibonacci(n):\n", linePrefix is "    ", suffix begins with "\n    return result\n".
const fimInput = {
    inputPrefix: "def fibonacci(n):\n",
    inputSuffix: "\n    return result\n",
    prompt: "",
    linePrefix: "    ",
};

function makeConfig(overrides = {}) {
    return {
        endpoint,
        model,
        apiKey: "",
        mode: "auto",
        openaiPromptTemplate: DEFAULT_TEMPLATE,
        openaiStopStrings: DEFAULT_STOP_STRINGS,
        nPrefix: 256,
        nSuffix: 64,
        nPredict: 32,
        tMaxPromptMs: 5000,
        tMaxPredictMs: 5000,
        debounceMs: 0,
        maxLineSuffix: 8,
        auto: true,
        maxCacheKeys: 16,
        statusBar: true,
        statusBarTimings: false,
        ringNChunks: 16,
        prefetch: false,
        ...overrides,
    };
}

if (!endpoint) {
    test("integration tests skipped (set MORTAR_TEST_ENDPOINT to enable)", { skip: true }, () => {});
} else {
    test(`auto mode resolves protocol and returns non-empty content (${endpoint})`, async () => {
        const client = new FimClient(makeConfig({ mode: "auto" }));
        const ac = new AbortController();
        const res = await client.getCompletion(fimInput, ac.signal);
        assert.ok(res, "response should be defined");
        assert.ok(res.content && res.content.length > 0, `expected non-empty content, got ${JSON.stringify(res)}`);
        assert.ok(["infill", "openai", "chat"].includes(res.protocol));
    });

    test(`chat /v1/chat/completions fallback returns non-empty content`, async () => {
        const client = new FimClient(makeConfig({ mode: "chat" }));
        const ac = new AbortController();
        const res = await client.getCompletion(fimInput, ac.signal);
        assert.ok(res, "response should be defined");
        assert.equal(res.protocol, "chat");
        assert.ok(res.content && res.content.length > 0, `expected non-empty content, got ${JSON.stringify(res)}`);
    });

    test(`cancellation via AbortSignal rejects in-flight request`, async () => {
        const client = new FimClient(makeConfig({ mode: "auto", nPredict: 256 }));
        const ac = new AbortController();
        const p = client.getCompletion(fimInput, ac.signal);
        ac.abort();
        await assert.rejects(p);
    });
}
