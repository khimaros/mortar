import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { FimClient } from "../out/client.js";
import {
    DEFAULT_TEMPLATE,
    cleanChatCompletion,
    isKnownFimModel,
    pickTemplate,
    renderPromptTemplate,
    resolveFimSpec,
} from "../out/templates.js";

function makeConfig(endpoint, overrides = {}) {
    return {
        endpoint,
        model: "qwen3-coder-30b-a3b-instruct:Q8_0",
        apiKey: "",
        mode: "auto",
        openaiPromptTemplate: DEFAULT_TEMPLATE,
        openaiStopStrings: [
            "<|fim_prefix|>",
            "<|fim_suffix|>",
            "<|fim_middle|>",
            "<|endoftext|>",
            "<|file_sep|>",
            "<|repo_name|>",
        ],
        nPrefix: 256,
        nSuffix: 64,
        nPredict: 64,
        tMaxPromptMs: 500,
        tMaxPredictMs: 1000,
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

async function withMockServer(handler, fn) {
    const requests = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            const parsed = body ? JSON.parse(body) : undefined;
            requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
            handler(req, res, parsed, requests);
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const endpoint = `http://127.0.0.1:${port}`;
    try {
        await fn(endpoint, requests);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test("templates: distinguishes FIM models from non-FIM chat/reasoning models", () => {
    assert.equal(isKnownFimModel("qwen3-coder-30b-a3b-instruct:Q8_0"), true);
    assert.equal(isKnownFimModel("Qwen/Qwen3-Coder-Next"), true);
    assert.equal(isKnownFimModel("qwen2.5-coder-7b"), true);
    assert.equal(isKnownFimModel("deepseek-coder-v2-lite"), true);
    assert.equal(isKnownFimModel("starcoder2-15b"), true);
    assert.equal(isKnownFimModel("codellama-7b-hf"), true);
    assert.equal(isKnownFimModel("codestral-22b"), true);
    assert.equal(isKnownFimModel("codegemma-7b"), true);
    assert.equal(isKnownFimModel("granite-code-8b"), true);

    assert.equal(isKnownFimModel("deepseek-r1-distill-qwen-32b"), false);
    assert.equal(isKnownFimModel("deepseek-v3"), false);
    assert.equal(isKnownFimModel("qwen3-30b-a3b-instruct"), false);
    assert.equal(isKnownFimModel("llama-3.3-70b-instruct"), false);
    assert.equal(isKnownFimModel("gemma-3-27b-it"), false);
    assert.equal(isKnownFimModel("gpt-4o"), false);
    assert.equal(isKnownFimModel("claude-sonnet-4"), false);
});

test("templates: StarCoder, CodeLlama, DeepSeek, and Codestral get accurate templates and stop strings", () => {
    const starcoder = resolveFimSpec("starcoder2-15b", DEFAULT_TEMPLATE, []);
    assert.equal(starcoder.template, "<fim_prefix>{prefix}{prompt}<fim_suffix>{suffix}<fim_middle>");
    assert.ok(starcoder.stop.includes("<file_sep>"));

    const deepseek = resolveFimSpec("deepseek-coder-6.7b", DEFAULT_TEMPLATE, []);
    assert.ok(deepseek.template.includes("<|fim\u2581begin|>"));
    assert.ok(deepseek.stop.includes("<|EOT|>"));
    assert.ok(deepseek.stop.includes("<|fim\u2581end|>"));

    const codestral = resolveFimSpec("codestral-22b", DEFAULT_TEMPLATE, []);
    assert.equal(codestral.template, "[SUFFIX]{suffix}[PREFIX]{prefix}{prompt}");
    assert.ok(codestral.stop.includes("</s>"));

    const codellama = resolveFimSpec("codellama-7b", DEFAULT_TEMPLATE, []);
    assert.equal(codellama.template, "<PRE> {prefix}{prompt}<SUF>{suffix}<MID>");
    assert.ok(codellama.stop.includes("<EOT>"));

    assert.equal(pickTemplate("starcoder2-15b", DEFAULT_TEMPLATE), starcoder.template);
});

test("templates: renderPromptTemplate handles $ sequences and literal placeholders in user code", () => {
    const prefix = "const re = str.replace(/a/, '$& $$ $`'); // literal {prompt} {suffix}\n";
    const prompt = "const tpl = '{suffix}'; ";
    const suffix = "\nreturn '$&';";
    const rendered = renderPromptTemplate(DEFAULT_TEMPLATE, prefix, prompt, suffix);
    assert.equal(
        rendered,
        `<|fim_prefix|>${prefix}${prompt}<|fim_suffix|>${suffix}<|fim_middle|>`,
    );
});

test("templates: cleanChatCompletion strips thinking tags, unclosed fences, and cursor markers", () => {
    const raw = "<think>let me figure out the return value</think>\n```ts\nreturn a + b;\n```";
    assert.equal(cleanChatCompletion(raw, "function add(a, b) {\n    ", "\n}"), "return a + b;");

    const unclosedFence = "```python\nfib = [0, 1]\nfor i in range(2, n):";
    assert.equal(cleanChatCompletion(unclosedFence, "def fib(n):\n    ", "\n    return fib"), "fib = [0, 1]\nfor i in range(2, n):");

    const echoedCursor = "<CURSOR>\n    fib = [0, 1]";
    assert.equal(cleanChatCompletion(echoedCursor, "def fib(n):\n    ", "\n"), "    fib = [0, 1]");

    const unclosedThink = "<think>reasoning...";
    assert.equal(cleanChatCompletion(unclosedThink, "", ""), "");
});

test("client auto mode: prefers native /infill when server supports it", async () => {
    await withMockServer((req, res, body) => {
        if (req.url === "/infill") {
            res.writeHead(200, { "Content-Type": "application/json" });
            if (body.n_predict === 0) {
                res.end(JSON.stringify({ content: "" }));
            } else {
                res.end(JSON.stringify({ content: "return 42;", timings: { predicted_n: 3, predicted_ms: 12 } }));
            }
            return;
        }
        res.writeHead(404);
        res.end();
    }, async (endpoint, requests) => {
        const client = new FimClient(makeConfig(endpoint));
        const res = await client.getCompletion(
            { inputPrefix: "function f() {\n", inputSuffix: "\n}", prompt: "    ", linePrefix: "    " },
            new AbortController().signal,
        );
        assert.equal(res?.content, "return 42;");
        assert.equal(res?.protocol, "infill");
        assert.equal(requests.every((r) => r.url === "/infill"), true);
    });
});

test("client auto mode: non-FIM model degrades from /infill 400 straight to /v1/chat/completions", async () => {
    await withMockServer((req, res) => {
        if (req.url === "/infill") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "model does not support infill" } }));
            return;
        }
        if (req.url === "/v1/chat/completions") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                choices: [{ message: { content: "```ts\nreturn n <= 1 ? n : fib(n - 1) + fib(n - 2);\n```" } }],
                usage: { completion_tokens: 18 },
            }));
            return;
        }
        res.writeHead(500);
        res.end("unexpected endpoint: " + req.url);
    }, async (endpoint, requests) => {
        const client = new FimClient(makeConfig(endpoint, { model: "llama-3.3-70b-instruct" }));
        const res = await client.getCompletion(
            { inputPrefix: "function fib(n: number) {\n", inputSuffix: "\n}", prompt: "", linePrefix: "    " },
            new AbortController().signal,
        );
        assert.equal(res?.content, "return n <= 1 ? n : fib(n - 1) + fib(n - 2);");
        assert.equal(res?.protocol, "chat");
        assert.equal(requests.some((r) => r.url === "/v1/completions"), false);
        const chatReq = requests.find((r) => r.url === "/v1/chat/completions");
        assert.ok(chatReq.body.messages.length >= 2);
    });
});

test("client auto mode: FIM model degrades /infill 404 -> /v1/completions -> /v1/chat/completions", async () => {
    await withMockServer((req, res) => {
        if (req.url === "/infill" || req.url === "/v1/completions") {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "not found" } }));
            return;
        }
        if (req.url === "/v1/chat/completions") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                choices: [{ message: { content: "return x * 2;" } }],
                usage: { completion_tokens: 5 },
            }));
            return;
        }
        res.writeHead(404);
        res.end();
    }, async (endpoint, requests) => {
        const client = new FimClient(makeConfig(endpoint, { model: "qwen3-coder-30b-a3b-instruct:Q8_0" }));
        const res = await client.getCompletion(
            { inputPrefix: "const dbl = (x: number) => {\n", inputSuffix: "\n};", prompt: "", linePrefix: "    " },
            new AbortController().signal,
        );
        assert.equal(res?.content, "return x * 2;");
        assert.equal(res?.protocol, "chat");
        assert.deepEqual(
            requests.map((r) => r.url),
            ["/infill", "/v1/completions", "/v1/chat/completions"],
        );
    });
});

test("client auto mode: aborted /infill probe rethrows AbortError without locking into openai", async () => {
    let calls = 0;
    await withMockServer((req, res, body) => {
        calls++;
        if (calls === 1) {
            // hold first request open so AbortController cancels it
            setTimeout(() => {
                if (!res.writableEnded) {
                    res.writeHead(200);
                    res.end("{}");
                }
            }, 500);
            return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ content: body.n_predict === 0 ? "" : "ok()" }));
    }, async (endpoint) => {
        const client = new FimClient(makeConfig(endpoint));
        const ac1 = new AbortController();
        setTimeout(() => ac1.abort(), 30);
        await assert.rejects(
            client.getCompletion({ inputPrefix: "a\n", inputSuffix: "\nb", prompt: "" }, ac1.signal),
            (err) => err?.name === "AbortError",
        );
        const res = await client.getCompletion(
            { inputPrefix: "a\n", inputSuffix: "\nb", prompt: "" },
            new AbortController().signal,
        );
        assert.equal(res?.protocol, "infill");
        assert.equal(res?.content, "ok()");
    });
});

test("client surfaces HTTP errors instead of returning undefined silently", async () => {
    await withMockServer((_req, res) => {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    }, async (endpoint) => {
        const client = new FimClient(makeConfig(endpoint, { mode: "infill" }));
        await assert.rejects(
            client.getCompletion({ inputPrefix: "a\n", inputSuffix: "\nb", prompt: "" }, new AbortController().signal),
            /401.*invalid api key/i,
        );
    });
});

test("client auto mode: llama-server HTTP 501 on /infill degrades directly to chat even with empty model", async () => {
    await withMockServer((req, res) => {
        if (req.url === "/infill") {
            res.writeHead(501, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                error: {
                    code: 501,
                    message: "Infill is not supported by this model: prefix token is missing.",
                    type: "not_supported_error",
                },
            }));
            return;
        }
        if (req.url === "/v1/chat/completions") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                choices: [{ message: { content: "return a + b;" } }],
                usage: { completion_tokens: 5 },
            }));
            return;
        }
        res.writeHead(500);
        res.end("unexpected endpoint: " + req.url);
    }, async (endpoint, requests) => {
        const client = new FimClient(makeConfig(endpoint, { model: "" }));
        const res = await client.getCompletion(
            { inputPrefix: "function add(a, b) {\n", inputSuffix: "\n}", prompt: "", linePrefix: "    " },
            new AbortController().signal,
        );
        assert.equal(res?.content, "return a + b;");
        assert.equal(res?.protocol, "chat");
        assert.deepEqual(requests.map((r) => r.url), ["/infill", "/v1/chat/completions"]);
    });
});

test("client chat mode: disables thinking by default and retries without extra kwargs on strict 400", async () => {
    await withMockServer((req, res, body) => {
        if (req.url === "/v1/chat/completions") {
            if ("chat_template_kwargs" in body || "reasoning_effort" in body) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: { message: "Unrecognized request argument supplied: chat_template_kwargs" } }));
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                choices: [{ message: { content: "return x + 1;" } }],
                usage: { completion_tokens: 4 },
            }));
            return;
        }
        res.writeHead(404);
        res.end();
    }, async (endpoint, requests) => {
        const client = new FimClient(makeConfig(endpoint, { mode: "chat", model: "gpt-4o" }));
        const r1 = await client.getCompletion(
            { inputPrefix: "const inc = (x: number) => {\n", inputSuffix: "\n};", prompt: "", linePrefix: "    " },
            new AbortController().signal,
        );
        assert.equal(r1?.content, "return x + 1;");
        assert.equal(requests.length, 2);
        assert.equal("chat_template_kwargs" in requests[0].body, true);
        assert.equal("chat_template_kwargs" in requests[1].body, false);

        // second call remembers strict provider and succeeds in 1 request
        const r2 = await client.getCompletion(
            { inputPrefix: "const inc = (x: number) => {\n", inputSuffix: "\n};", prompt: "", linePrefix: "    " },
            new AbortController().signal,
        );
        assert.equal(r2?.content, "return x + 1;");
        assert.equal(requests.length, 3);
    });
});

test("client stop sequences: forwarded to /infill, merged in /v1/completions, and single-line guided in /v1/chat/completions", async () => {
    await withMockServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url === "/infill") {
            res.end(JSON.stringify({ content: "return 1;" }));
            return;
        }
        if (req.url === "/v1/completions") {
            res.end(JSON.stringify({ choices: [{ text: "return 2;" }] }));
            return;
        }
        if (req.url === "/v1/chat/completions") {
            res.end(JSON.stringify({ choices: [{ message: { content: "return 3;" } }] }));
            return;
        }
        res.end("{}");
    }, async (endpoint, requests) => {
        const stop = ["\n", "\r\n"];
        const req = { inputPrefix: "function f() {\n", inputSuffix: "\n}", prompt: "    ", linePrefix: "    ", stop };

        const cInfill = new FimClient(makeConfig(endpoint, { mode: "infill" }));
        await cInfill.getCompletion(req, new AbortController().signal);
        assert.deepEqual(requests[0].body.stop, stop);

        const cOpenai = new FimClient(makeConfig(endpoint, { mode: "openai", model: "qwen2.5-coder-7b" }));
        await cOpenai.getCompletion(req, new AbortController().signal);
        assert.ok(requests[1].body.stop.includes("\n"));
        assert.ok(requests[1].body.stop.includes("\r\n"));
        assert.ok(requests[1].body.stop.includes("<|fim_middle|>"));

        const cChat = new FimClient(makeConfig(endpoint, { mode: "chat", model: "llama-3.3-70b-instruct" }));
        await cChat.getCompletion(req, new AbortController().signal);
        assert.match(requests[2].body.messages[0].content, /single line/i);
        assert.equal(requests[2].body.stop, undefined);
    });
});

test("client openai mode: preserves cursor indentation on blank indented line", async () => {
    await withMockServer((req, res) => {
        if (req.url === "/v1/completions") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ choices: [{ text: "return 1;" }] }));
            return;
        }
        res.writeHead(404);
        res.end();
    }, async (endpoint, requests) => {
        const client = new FimClient(makeConfig(endpoint, { mode: "openai", model: "qwen2.5-coder-7b" }));
        await client.getCompletion(
            { inputPrefix: "function f() {\n", inputSuffix: "\n}", prompt: "", linePrefix: "    " },
            new AbortController().signal,
        );
        assert.equal(requests.length, 1);
        assert.ok(
            requests[0].body.prompt.includes("<|fim_prefix|>function f() {\n    <|fim_suffix|>"),
            `expected indentation preserved in prompt, got: ${JSON.stringify(requests[0].body.prompt)}`,
        );
    });
});
