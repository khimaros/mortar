import { Config, Mode } from "./config";
import {
    DEFAULT_TEMPLATE,
    cleanChatCompletion,
    renderPromptTemplate,
    resolveFimSpec,
} from "./templates";

export type Protocol = Exclude<Mode, "auto">;

export interface FimRequest {
    inputPrefix: string;
    inputSuffix: string;
    prompt: string;
    linePrefix?: string;
    nIndent?: number;
    inputExtra?: { text: string; filename: string }[];
    stop?: string[];
}

export interface FimResponse {
    content: string;
    model?: string;
    predictedN?: number;
    predictedMs?: number;
    protocol: Protocol;
}

export class HttpError extends Error {
    constructor(public readonly status: number, message: string) {
        super(message);
        this.name = "HttpError";
    }
}

const CAPABILITY_ERROR_STATUSES = new Set([400, 404, 405, 422, 501]);
const INFILL_UNSUPPORTED_RE = /infill|fim|not.?supported|prefix token|suffix token|middle token/i;
const CHAT_SYSTEM_PROMPT =
    "you are a code fill-in-the-middle engine. return only the exact raw code to insert at <CURSOR> between <PREFIX> and <SUFFIX>. do not repeat prefix or suffix text. no explanations, no markdown fences.";
const CHAT_SINGLE_LINE_HINT = " return a single line of code only.";

function isAbortError(err: unknown): boolean {
    return typeof err === "object" && err !== null && (err as { name?: string }).name === "AbortError";
}

function isUnsupportedStatus(status: number, detail: string): boolean {
    if (CAPABILITY_ERROR_STATUSES.has(status)) return true;
    return status === 500 && INFILL_UNSUPPORTED_RE.test(detail);
}

async function readErrorDetail(res: Response): Promise<string> {
    try {
        const text = await res.text();
        if (!text) return res.statusText || "request failed";
        try {
            const parsed = JSON.parse(text) as any;
            const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
            if (typeof msg === "string" && msg.trim()) return msg.trim();
        } catch {
            // plain-text error body
        }
        return text.trim().slice(0, 200);
    } catch {
        return res.statusText || "request failed";
    }
}

// picks native /infill, openai /v1/completions (fim), or /v1/chat/completions (non-fim).
export class FimClient {
    private resolvedMode: Protocol | undefined;
    private chatDisableThinking = true;
    constructor(private cfg: Config) {}

    reset(cfg: Config): void {
        this.cfg = cfg;
        this.resolvedMode = undefined;
        this.chatDisableThinking = true;
    }

    get activeProtocol(): Protocol | undefined {
        return this.cfg.mode === "auto" ? this.resolvedMode : this.cfg.mode;
    }

    async getCompletion(req: FimRequest, signal: AbortSignal): Promise<FimResponse | undefined> {
        if (this.cfg.mode !== "auto") {
            return this.dispatch(this.cfg.mode, req, signal);
        }
        if (this.resolvedMode) {
            return this.dispatchAuto(this.resolvedMode, req, signal);
        }
        const mode = await this.probeInfill(signal);
        return this.dispatchAuto(mode, req, signal);
    }

    private async dispatch(mode: Protocol, req: FimRequest, signal: AbortSignal): Promise<FimResponse> {
        if (mode === "infill") return this.callInfill(req, signal);
        if (mode === "openai") return this.callOpenai(req, signal);
        return this.callChat(req, signal);
    }

    // in auto mode, degrade cleanly from infill -> openai -> chat on capability errors.
    private async dispatchAuto(mode: Protocol, req: FimRequest, signal: AbortSignal): Promise<FimResponse> {
        try {
            return await this.dispatch(mode, req, signal);
        } catch (err) {
            if (isAbortError(err) || !(err instanceof HttpError)) throw err;
            if (!isUnsupportedStatus(err.status, err.message)) throw err;
            if (mode === "infill") {
                const next = this.nextAfterInfill(err.status, err.message);
                this.resolvedMode = next;
                return this.dispatchAuto(next, req, signal);
            }
            if (mode === "openai") {
                this.resolvedMode = "chat";
                return this.callChat(req, signal);
            }
            throw err;
        }
    }

    private nextAfterInfill(status: number, detail: string): Exclude<Protocol, "infill"> {
        const hasCustomTemplate = Boolean(
            this.cfg.openaiPromptTemplate && this.cfg.openaiPromptTemplate !== DEFAULT_TEMPLATE,
        );
        if (hasCustomTemplate) return "openai";
        // llama-server returns 501 when the loaded model itself lacks FIM vocab tokens.
        if (status === 501 || INFILL_UNSUPPORTED_RE.test(detail)) return "chat";
        const spec = resolveFimSpec(
            this.cfg.model,
            this.cfg.openaiPromptTemplate,
            this.cfg.openaiStopStrings,
        );
        if (spec.fimCapable || !this.cfg.model.trim()) return "openai";
        return "chat";
    }

    private async probeInfill(signal: AbortSignal): Promise<Protocol> {
        const body: Record<string, unknown> = {
            input_prefix: "",
            input_suffix: "",
            input_extra: [],
            prompt: "",
            n_predict: 0,
            samplers: [],
            cache_prompt: true,
            t_max_prompt_ms: 1,
        };
        if (this.cfg.model.trim()) body.model = this.cfg.model;

        const res = await this.post("/infill", body, signal);
        if (res.ok) {
            this.resolvedMode = "infill";
            return "infill";
        }
        const detail = await readErrorDetail(res);
        if (!isUnsupportedStatus(res.status, detail)) {
            throw new HttpError(res.status, `POST /infill -> ${res.status} ${detail}`);
        }
        const next = this.nextAfterInfill(res.status, detail);
        this.resolvedMode = next;
        return next;
    }

    private async callInfill(req: FimRequest, signal: AbortSignal): Promise<FimResponse> {
        const body: Record<string, unknown> = {
            input_prefix: req.inputPrefix,
            input_suffix: req.inputSuffix,
            input_extra: req.inputExtra ?? [],
            prompt: req.prompt,
            n_predict: this.cfg.nPredict,
            top_k: 40,
            top_p: 0.99,
            stream: false,
            samplers: ["top_k", "top_p", "infill"],
            cache_prompt: true,
            t_max_prompt_ms: this.cfg.tMaxPromptMs,
            t_max_predict_ms: this.cfg.tMaxPredictMs,
        };
        if (req.nIndent !== undefined) body.n_indent = req.nIndent;
        if (this.cfg.model.trim()) body.model = this.cfg.model;
        if (req.stop?.length) body.stop = req.stop;
        const started = Date.now();
        const res = await this.post("/infill", body, signal);
        if (!res.ok) {
            const detail = await readErrorDetail(res);
            throw new HttpError(res.status, `POST /infill -> ${res.status} ${detail}`);
        }
        const data = await res.json() as any;
        return {
            content: data.content ?? "",
            model: data.model,
            predictedN: data.timings?.predicted_n,
            predictedMs: data.timings?.predicted_ms ?? (Date.now() - started),
            protocol: "infill",
        };
    }

    private async callOpenai(req: FimRequest, signal: AbortSignal): Promise<FimResponse> {
        const spec = resolveFimSpec(
            this.cfg.model,
            this.cfg.openaiPromptTemplate,
            this.cfg.openaiStopStrings,
        );
        // openai mode has no n_indent field, so preserve full cursor-line prefix.
        const cursorPrompt = req.linePrefix ?? req.prompt;
        const prompt = renderPromptTemplate(
            spec.template,
            req.inputPrefix,
            cursorPrompt,
            req.inputSuffix,
        );
        const stop = req.stop?.length
            ? Array.from(new Set([...spec.stop, ...req.stop]))
            : spec.stop;
        const body: Record<string, unknown> = {
            model: this.cfg.model,
            prompt,
            max_tokens: this.cfg.nPredict,
            temperature: 0.1,
            top_p: 0.99,
            stream: false,
            stop,
        };
        const started = Date.now();
        const res = await this.post("/v1/completions", body, signal);
        if (!res.ok) {
            const detail = await readErrorDetail(res);
            throw new HttpError(res.status, `POST /v1/completions -> ${res.status} ${detail}`);
        }
        const data = await res.json() as any;
        return {
            content: data.choices?.[0]?.text ?? "",
            model: data.model,
            predictedN: data.usage?.completion_tokens,
            predictedMs: Date.now() - started,
            protocol: "openai",
        };
    }

    private async callChat(req: FimRequest, signal: AbortSignal): Promise<FimResponse> {
        const cursorPrompt = req.linePrefix ?? req.prompt;
        const fullPrefix = req.inputPrefix + cursorPrompt;
        const userMessage = `<PREFIX>\n${fullPrefix}<CURSOR>\n</PREFIX>\n<SUFFIX>\n${req.inputSuffix}</SUFFIX>`;
        const singleLine = Boolean(req.stop?.some((s) => s.includes("\n")));
        const systemPrompt = singleLine ? CHAT_SYSTEM_PROMPT + CHAT_SINGLE_LINE_HINT : CHAT_SYSTEM_PROMPT;
        const baseBody: Record<string, unknown> = {
            model: this.cfg.model,
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userMessage },
            ],
            max_tokens: this.cfg.nPredict,
            temperature: 0.1,
            top_p: 0.99,
            stream: false,
        };
        const body: Record<string, unknown> = this.chatDisableThinking
            ? { ...baseBody, reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } }
            : baseBody;

        const started = Date.now();
        let res = await this.post("/v1/chat/completions", body, signal);
        if (!res.ok && res.status === 400 && this.chatDisableThinking) {
            this.chatDisableThinking = false;
            res = await this.post("/v1/chat/completions", baseBody, signal);
        }
        if (!res.ok) {
            const detail = await readErrorDetail(res);
            throw new HttpError(res.status, `POST /v1/chat/completions -> ${res.status} ${detail}`);
        }
        const data = await res.json() as any;
        const raw = data.choices?.[0]?.message?.content ?? "";
        return {
            content: cleanChatCompletion(raw, fullPrefix, req.inputSuffix),
            model: data.model,
            predictedN: data.timings?.predicted_n ?? data.usage?.completion_tokens,
            predictedMs: data.timings?.predicted_ms ?? (Date.now() - started),
            protocol: "chat",
        };
    }

    private post(path: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (this.cfg.apiKey.trim()) headers["Authorization"] = `Bearer ${this.cfg.apiKey}`;
        return fetch(this.cfg.endpoint + path, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
        });
    }
}
