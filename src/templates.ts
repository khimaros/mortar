// per-model fim prompt templates, stop strings, and chat-completion cleanup.

export const DEFAULT_TEMPLATE = "<|fim_prefix|>{prefix}{prompt}<|fim_suffix|>{suffix}<|fim_middle|>";

export const DEFAULT_STOP_STRINGS = [
    "<|fim_prefix|>",
    "<|fim_suffix|>",
    "<|fim_middle|>",
    "<|endoftext|>",
    "<|file_sep|>",
    "<|repo_name|>",
];

export interface FimSpec {
    template: string;
    stop: string[];
    fimCapable: boolean;
}

interface ModelFamily {
    match: RegExp;
    exclude?: RegExp;
    template: string;
    stop: string[];
}

const DEEPSEEK_TEMPLATE = "<|fim\u2581begin|>{prefix}{prompt}<|fim\u2581hole|>{suffix}<|fim\u2581end|>";
const STARCODER_TEMPLATE = "<fim_prefix>{prefix}{prompt}<fim_suffix>{suffix}<fim_middle>";
const CODELLAMA_TEMPLATE = "<PRE> {prefix}{prompt}<SUF>{suffix}<MID>";
const CODESTRAL_TEMPLATE = "[SUFFIX]{suffix}[PREFIX]{prefix}{prompt}";

const MODEL_FAMILIES: ModelFamily[] = [
    {
        match: /deepseek.*coder|deepseek-v2\.5/i,
        exclude: /deepseek-r1|deepseek-v3|deepseek-v4/i,
        template: DEEPSEEK_TEMPLATE,
        stop: [
            "<|fim\u2581begin|>",
            "<|fim\u2581hole|>",
            "<|fim\u2581end|>",
            "<|EOT|>",
            "<|eos_token|>",
            "<|end\u2581of\u2581sentence|>",
        ],
    },
    {
        match: /starcoder|santacoder|octocoder|refact|mellum|granite.*code|stable-?code/i,
        template: STARCODER_TEMPLATE,
        stop: ["<fim_prefix>", "<fim_suffix>", "<fim_middle>", "<file_sep>", "<|endoftext|>"],
    },
    {
        match: /codellama/i,
        template: CODELLAMA_TEMPLATE,
        stop: ["<EOT>", "</s>", "<PRE>", "<SUF>", "<MID>"],
    },
    {
        match: /codestral|mistral.*fim/i,
        template: CODESTRAL_TEMPLATE,
        stop: ["[PREFIX]", "[SUFFIX]", "</s>"],
    },
    {
        match: /codegemma/i,
        template: DEFAULT_TEMPLATE,
        stop: ["<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|file_separator|>", "<eos>"],
    },
    {
        match: /qwen.*coder|yi-coder|seed-coder|\bfim\b/i,
        template: DEFAULT_TEMPLATE,
        stop: [...DEFAULT_STOP_STRINGS, "<|im_end|>"],
    },
];

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>\s*/gi;
const UNCLOSED_THINK_RE = /<think>[\s\S]*$/i;
const OPEN_FENCE_RE = /^\s*```[A-Za-z0-9_+-]*\r?\n/;
const CLOSE_FENCE_RE = /\r?\n?```\s*$/;
const MARKER_TAG_RE = /^(?:<\/?(?:CURSOR|PREFIX|SUFFIX)>[ \t]*\r?\n?)+/i;
const TRAILING_MARKER_RE = /(?:\r?\n?[ \t]*<\/?(?:CURSOR|PREFIX|SUFFIX)>)+$/i;
const PLACEHOLDER_RE = /\{(prefix|prompt|suffix)\}/g;

function matchFamily(model: string): ModelFamily | undefined {
    for (const family of MODEL_FAMILIES) {
        if (family.exclude && family.exclude.test(model)) continue;
        if (family.match.test(model)) return family;
    }
    return undefined;
}

function isDefaultStopList(stops: string[]): boolean {
    if (stops.length === 0) return true;
    if (stops.length !== DEFAULT_STOP_STRINGS.length) return false;
    return stops.every((s, i) => s === DEFAULT_STOP_STRINGS[i]);
}

export function isKnownFimModel(model: string): boolean {
    return matchFamily(model) !== undefined;
}

export function resolveFimSpec(
    model: string,
    configuredTemplate: string,
    configuredStops: string[],
): FimSpec {
    const family = matchFamily(model);
    const hasCustomTemplate = Boolean(configuredTemplate && configuredTemplate !== DEFAULT_TEMPLATE);
    const template = hasCustomTemplate ? configuredTemplate : (family?.template ?? DEFAULT_TEMPLATE);
    const stop = !isDefaultStopList(configuredStops)
        ? configuredStops
        : (family?.stop ?? DEFAULT_STOP_STRINGS);
    return {
        template,
        stop,
        fimCapable: hasCustomTemplate || family !== undefined,
    };
}

export function pickTemplate(model: string, configured: string): string {
    return resolveFimSpec(model, configured, []).template;
}

// single-pass substitution prevents $-backreference and nested-placeholder corruption.
export function renderPromptTemplate(
    template: string,
    prefix: string,
    prompt: string,
    suffix: string,
): string {
    const values: Record<string, string> = { prefix, prompt, suffix };
    return template.replace(PLACEHOLDER_RE, (_, key: string) => values[key] ?? "");
}

// strip reasoning tags, markdown fences, echoed prompt markers, and prefix/suffix echoes.
export function cleanChatCompletion(raw: string, prefix: string, suffix: string): string {
    let text = raw.replace(THINK_BLOCK_RE, "").replace(UNCLOSED_THINK_RE, "");
    if (OPEN_FENCE_RE.test(text)) {
        text = text.replace(OPEN_FENCE_RE, "").replace(CLOSE_FENCE_RE, "");
    }
    text = text.replace(MARKER_TAG_RE, "").replace(TRAILING_MARKER_RE, "");
    text = text.replace(/^\r?\n/, "");
    if (!text.trim()) return "";

    const lastPrefixLine = prefix.split(/\r?\n/).pop() ?? "";
    if (lastPrefixLine.trim() && text.startsWith(lastPrefixLine)) {
        text = text.slice(lastPrefixLine.length);
    }
    const firstSuffixLine = suffix.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
    if (firstSuffixLine && text.endsWith(firstSuffixLine)) {
        text = text.slice(0, -firstSuffixLine.length);
    }
    return text;
}
