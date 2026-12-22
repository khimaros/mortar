# design

## overview

mortar is a minimal vs code extension that provides fill-in-the-middle
code autocomplete backed by a remote inference server. it is a stripped-down
port of the fim path from [llama.vscode](https://github.com/ggml-org/llama.vscode)
and [llama.vim](https://github.com/ggml-org/llama.vim), with a second code path
for openai-compatible `/v1/completions` so it works against llama.cpp, vllm,
tabbyapi, llama-swap, etc.

## modules (src/)

- `config.ts` -- reads `mortar.*` settings and re-exports `normalizeEndpoint`.
- `client.ts` -- single class `FimClient` implementing a 3-tier degradation chain:
  1. native llama.cpp `/infill` (preferred; server applies GGUF FIM tokens and accepts `input_extra` + `n_indent`),
  2. OpenAI-compatible `/v1/completions` with per-model FIM templates and stop strings,
  3. OpenAI-compatible `/v1/chat/completions` instruct-FIM for non-FIM models and chat-only providers.
  in `auto` mode it probes `/infill` once with `n_predict:0`, never caches transient or aborted probe failures, and surfaces HTTP errors clearly via `HttpError`.
- `cache.ts` -- small lru keyed by `sha1(prefix\0suffix\0prompt)`. exposes
  `lookupWithPromptPrefix` so typing forward reuses a cached completion by
  trimming the matching head off its cached content.
- `util.ts` -- endpoint normalization (`normalizeEndpoint`), context and prefetch builders (`buildFimContext`, `buildPrefetchContext`), plus bounds-safe `shouldDiscardSuggestion` and `trimSuggestion`.
- `provider.ts` -- vscode `InlineCompletionItemProvider`. debounces automatic
  triggers, serializes inflight requests, cancels stale prefetches, honors the cancellation token (wired
  to an `AbortController`), and filters/caches results.
- `extension.ts` -- wires the provider, registers commands (respecting workspace vs global settings), and re-reads config
  on change.
- `statusbar.ts` -- right-aligned `StatusBarItem` reflecting state
  (idle / disabled / thinking / done-with-timings / error) and active protocol in the tooltip. clicking it opens
  the mortar quick-pick menu. hidden when `mortar.statusBar` is false.
- `models.ts` -- `listModels(endpoint, apiKey)` hits `GET {endpoint}/v1/models`,
  returning the sorted list of model ids for the setup quick-pick.
- `templates.ts` -- per-model FIM prompt templates and stop strings (Qwen Coder, DeepSeek Coder, StarCoder/SantaCoder/Granite/StableCode, CodeLlama, Codestral, CodeGemma), single-pass `renderPromptTemplate`, and `cleanChatCompletion` (strips `<think>` blocks, markdown fences, and boundary echoes).
- `context.ts` -- `ContextRing`, a small ring buffer of workspace-relative chunks captured from
  `onDidChangeTextDocument`. the most-recent chunks (minus the active file)
  ride along as `input_extra` on each completion. ported loosely from
  llama.vim's `s:pick_chunk`.

## protocol degradation

in `auto` mode, `FimClient` degrades predictably from highest-fidelity FIM to broadest compatibility:

1. **native `/infill` (`llama-server` / `llama-swap`)**: probed first with `n_predict: 0`. used whenever the server returns `200 OK`.
2. **OpenAI `/v1/completions` (FIM)**: used when `/infill` is absent (`404`/`405`) and either the model matches a known FIM family or `mortar.openaiPromptTemplate` was customized. selects matching FIM tokens and stop strings automatically.
3. **OpenAI `/v1/chat/completions` (non-FIM instruct-FIM)**: used directly when `llama-server` reports that the loaded model lacks FIM tokens (`HTTP 501` / infill unsupported), when `/v1/completions` is unavailable, or when the model is a non-FIM chat/reasoning model (e.g. `llama-3`, `gemma-3`, `deepseek-r1`, `gpt-4o`, `claude`). responses are cleaned to remove `<think>` tags and markdown fences.

transient network failures and `AbortError` cancellations never lock in a degraded tier. the active tier is shown in the status bar tooltip.

## request shapes

### native /infill (preferred)

```
POST {endpoint}/infill
{
  input_prefix, input_suffix, input_extra: [], prompt,
  n_predict, top_k: 40, top_p: 0.99, stream: false,
  samplers: ["top_k","top_p","infill"],
  cache_prompt: true,
  t_max_prompt_ms, t_max_predict_ms,
  n_indent?, model?
}
```

response: `{ content, timings: { predicted_n, predicted_ms }, model, ... }`.

### openai fallback

```
POST {endpoint}/v1/completions
{
  model, prompt: template({prefix,suffix,prompt}),
  max_tokens, temperature: 0.1, top_p: 0.99, stream: false,
  stop: ["<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|endoftext|>", "<|file_sep|>", "<|repo_name|>"]
}
```

response: `{ choices: [{ text }], usage, model }`.

default template is qwen-style: `<|fim_prefix|>{prefix}{prompt}<|fim_suffix|>{suffix}<|fim_middle|>`.
override via `mortar.openaiPromptTemplate` for other families (codellama,
deepseek).

### chat fallback (non-fim / chat-only providers)

```
POST {endpoint}/v1/chat/completions
{
  model,
  messages: [
    { role: "system", content: "fill-in-the-middle code engine..." },
    { role: "user", content: "<PREFIX>\n{prefix}{linePrefix}<CURSOR>\n</PREFIX>\n<SUFFIX>\n{suffix}</SUFFIX>" }
  ],
  max_tokens, temperature: 0.1, top_p: 0.99, stream: false
}
```

response: `{ choices: [{ message: { content } }], usage, model }`. `<think>` blocks, markdown code fences, and echoed boundary text are stripped before display.

## context gathering

- `input_prefix` = up to `nPrefix` lines above the cursor, joined with `\n`, plus trailing newline.
- `prompt` = text on the cursor line from column 0 to cursor. if it is only
  whitespace, treat as empty and remember `spacesToRemove` so we can strip the
  same amount of leading whitespace from the suggestion.
- `input_suffix` = remainder of the cursor line + up to `nSuffix` lines below.
- `n_indent` = leading-whitespace count of the cursor line (native mode only).
- `input_extra` = up to `ringNChunks` recent chunks from other files, most-recent
  first. only used by native `/infill` (the openai surface has no equivalent).

## control flow

1. `provideInlineCompletionItems` fires (automatic or manual).
2. if automatic and `auto=false`, return null. if automatic and `maxLineSuffix`
   exceeded, return null.
3. debounce on automatic triggers. wait for any inflight request to finish.
4. try the cache with prompt-prefix lookup.
5. on miss, call `FimClient.getCompletion` with an `AbortController` bound to
   the vs code cancellation token.
6. split, trim, run `shouldDiscardSuggestion`, `trimSuggestion`.
7. cache and return as `InlineCompletionItem`s.
8. if `mortar.prefetch` is on, simulate the user accepting the suggestion,
   compute the new prefix/suffix/prompt, and fire a background `getCompletion`
   that populates the cache so the post-accept re-trigger hits instantly.

## settings

all configuration keys live under `mortar.*`:

- `mortar.endpoint` -- base URL of the inference server (default `http://localhost:7860`; trailing `/v1`, `/v1/completions`, `/v1/chat/completions`, or `/infill` stripped automatically).
- `mortar.model` -- model name to request (optional when the server serves a single loaded model).
- `mortar.apiKey` -- optional bearer token sent in the `Authorization` header.
- `mortar.mode` -- `auto` (default; `/infill` -> `/v1/completions` -> `/v1/chat/completions`), `infill`, `openai`, or `chat`.
- `mortar.openaiPromptTemplate` -- FIM template for OpenAI mode (default `<|fim_prefix|>{prefix}{prompt}<|fim_suffix|>{suffix}<|fim_middle|>`).
- `mortar.openaiStopStrings` -- stop strings used in OpenAI mode.
- `mortar.nPrefix` / `mortar.nSuffix` -- lines before/after cursor included in context (defaults `256` / `64`).
- `mortar.nPredict` -- max tokens to predict (default `128`).
- `mortar.tMaxPromptMs` / `mortar.tMaxPredictMs` -- server-side prompt and prediction time budgets for native `/infill` (defaults `500` / `1000`).
- `mortar.debounceMs` -- debounce delay before automatic completions fire (default `150`).
- `mortar.maxLineSuffix` -- skip automatic completion when more than this many characters follow the cursor on the current line (default `8`).
- `mortar.auto` -- trigger completions automatically while typing (default `true`).
- `mortar.maxCacheKeys` -- LRU completion cache capacity (default `250`).
- `mortar.statusBar` -- show the right-aligned status bar item (default `true`).
- `mortar.statusBarTimings` -- show completion timings inline on the status bar (default `false`; timings always appear in the tooltip).
- `mortar.ringNChunks` -- max recent chunks from other open buffers sent as `input_extra` (default `16`, `0` disables).
- `mortar.prefetch` -- speculatively fetch the next completion after each accept (default `false`).
- `mortar.multilineCompletions` -- allow completions to span multiple lines (default `true`; when `false`, sends newline stop sequences on `/infill` and `/v1/completions`, guides single-line output on `/v1/chat/completions`, and clamps suggestions to one line).

## commands

- `mortar.triggerCompletion` -- force a fresh (non-cached) suggestion.
- `mortar.toggleAuto` -- flip `mortar.auto`.
- `mortar.setup` / `mortar.configureEndpoint` / `mortar.selectModel` -- onboarding.
- `mortar.showMenu` -- quick-pick of all of the above (also bound to the status bar click).
- `mortar.openSettings` -- jump to the extension's settings pane.
- `mortar.acceptLine` / `mortar.acceptWord` -- thin wrappers over
  `editor.action.inlineSuggest.acceptNextLine` / `acceptNextWord` for keybindings.

## reference

- `reference/llama.vscode/` -- upstream vs code extension (full feature set).
- `reference/llama.vim/` -- upstream vim plugin (closest in spirit to this extension).
