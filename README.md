# <img src="resources/logo.png" alt="" width="40"> mortar

minimal fill-in-the-middle (FIM) code autocomplete for VS Code backed by a remote llama.cpp or OpenAI-compatible server.

![mortar dark OLED VS Code FIM completion](docs/media/hero.png)

status: active | tags: ai, desktop

most AI editor extensions bundle chat sidebars, local model managers, and account logins when all you want is fast inline completions from a server you already run. mortar keeps only the FIM ghost-text loop, talks directly to your llama.cpp or OpenAI-compatible endpoint, and stays out of your way.

## features

- **predictable 3-tier protocol degradation**: uses native llama.cpp `/infill` when the model supports FIM, degrades to OpenAI `/v1/completions` with per-model FIM templates/stops (Qwen Coder, DeepSeek Coder, StarCoder, CodeLlama, Codestral, CodeGemma), and degrades to `/v1/chat/completions` instruct-FIM for non-FIM models and chat-only providers.
- **two-field setup**: click the status bar item to enter an endpoint and pick a model from `/v1/models` with optional bearer auth.
- **forward-typing LRU cache**: reuses cached completions as you keep typing and supports optional post-accept prefetching.
- **cross-file context ring**: sends recent workspace-relative chunks from other edited buffers as `input_extra` when using native `/infill`.
- **partial accept & quiet status bar**: accept completions by line or word, and inspect active protocol and latency/tokens in the tooltip or inline.

## quick start

install from VS Code Marketplace, Open VSX, or a GitHub Releases `.vsix`:

```sh
code --install-extension khimaros.mortar
# or for VSCodium / Open VSX:
codium --install-extension khimaros.mortar
# or manually from a release asset after verifying SHA256SUMS:
sha256sum -c SHA256SUMS --ignore-missing && code --install-extension mortar-<version>.vsix
```

start a FIM-capable server (for example `llama-server` with an [Unsloth Qwen3-Coder quant](https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF)):

```sh
llama-server --fim-qwen-30b-default --port 7860
```

in VS Code, click the `mortar` status bar item and pick **Run setup** to enter your endpoint URL and select a model.

## usage

day-to-day workflow is automatic ghost-text suggestions while typing (`Tab` to accept). key settings and commands:

- `mortar.endpoint` / `mortar.model` -- server base URL (trailing `/v1`, `/v1/completions`, `/v1/chat/completions`, or `/infill` stripped) and model ID; optional `mortar.apiKey` for bearer auth.
- `mortar.mode` -- `auto` (default), `infill`, `openai`, or `chat`.
- `mortar.multilineCompletions` -- allow multi-line completions (default `true`; set `false` for fast single-line suggestions).
- `Mortar: Show Menu` -- quick-pick for setup, endpoint, model, toggle, and settings (also bound to clicking the status bar item).
- `Mortar: Trigger Completion` / `Mortar: Toggle Automatic Completion` -- force a fresh completion or pause auto-triggering.
- `Mortar: Accept Next Line of Completion` / `Mortar: Accept Next Word of Completion` -- keybinding wrappers for partial acceptance.

see [DESIGN.md](DESIGN.md) for the complete `mortar.*` settings reference.

## architecture

```text
cursor edit -> debounce + ContextRing -> LruCache lookup
                                             | (miss)
                                             v
  inline ghost text <- trim/dedup <- FimClient (/infill -> /v1/completions -> /v1/chat/completions)
```

`provider.ts` debounces automatic triggers, cancels stale requests and prefetches via `AbortController`, checks `cache.ts` (including forward-typing prefix reuse), and delegates misses to `client.ts`. in `auto` mode, `client.ts` probes `/infill` first (preferring native llama.cpp FIM), falls back to `/v1/completions` with matched FIM templates and stop strings from `templates.ts` for FIM-capable models on non-llama.cpp servers, and degrades to `/v1/chat/completions` instruct-FIM when `llama-server` reports a model lacks FIM tokens (`HTTP 501`) or when targeting a non-FIM / chat-only provider. the active tier is shown in the status bar tooltip.

caveats: mortar talks strictly to an existing remote server and never spawns a local inference process; cross-file `input_extra` chunks only apply on native `/infill`, and non-FIM chat fallback has higher latency and lower positional precision than native FIM models. see [DESIGN.md](DESIGN.md) for wire schemas and module details.

## development

toolchains (`node`, `python`) are pinned in [mise.toml](mise.toml):

```sh
mise install
make            # compile and package dist/mortar-<version>.vsix
make lint       # eslint and ASCII/hygiene checks
make test       # unit tests and workflow/metadata validation
make test-e2e   # release package + .vsix/SHA256SUMS verification
make precommit  # full pre-commit gate
make release    # package dist/mortar-<version>.vsix + dist/SHA256SUMS
make media      # regenerate resources/logo.png and docs/media/hero.png
make bump       # file-only version bump (LEVEL=minor|patch|major or VERSION=X.Y.Z)
```

press `F5` in VS Code to launch the extension host. live-server integration tests run when `MORTAR_TEST_ENDPOINT` (and optional `MORTAR_TEST_MODEL`) are set:

```sh
MORTAR_TEST_ENDPOINT=http://localhost:7860 MORTAR_TEST_MODEL=qwen3-coder-30b-a3b-instruct:Q8_0 make test
```

see [REQUIREMENTS.md](REQUIREMENTS.md), [DESIGN.md](DESIGN.md), and [ROADMAP.md](ROADMAP.md).
