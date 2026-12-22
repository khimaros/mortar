import * as vscode from "vscode";
import { DEFAULT_STOP_STRINGS, DEFAULT_TEMPLATE } from "./templates";
import { normalizeEndpoint } from "./util";

export { normalizeEndpoint };

export type Mode = "auto" | "infill" | "openai" | "chat";

export interface Config {
    endpoint: string;
    model: string;
    apiKey: string;
    mode: Mode;
    openaiPromptTemplate: string;
    openaiStopStrings: string[];
    nPrefix: number;
    nSuffix: number;
    nPredict: number;
    tMaxPromptMs: number;
    tMaxPredictMs: number;
    debounceMs: number;
    maxLineSuffix: number;
    auto: boolean;
    maxCacheKeys: number;
    statusBar: boolean;
    statusBarTimings: boolean;
    ringNChunks: number;
    prefetch: boolean;
    multilineCompletions: boolean;
}

export function readConfig(): Config {
    const c = vscode.workspace.getConfiguration("mortar");
    return {
        endpoint: normalizeEndpoint(c.get<string>("endpoint", "")),
        model: c.get<string>("model", ""),
        apiKey: c.get<string>("apiKey", ""),
        mode: c.get<Mode>("mode", "auto"),
        openaiPromptTemplate: c.get<string>("openaiPromptTemplate", DEFAULT_TEMPLATE),
        openaiStopStrings: c.get<string[]>("openaiStopStrings", DEFAULT_STOP_STRINGS),
        nPrefix: c.get<number>("nPrefix", 256),
        nSuffix: c.get<number>("nSuffix", 64),
        nPredict: c.get<number>("nPredict", 128),
        tMaxPromptMs: c.get<number>("tMaxPromptMs", 500),
        tMaxPredictMs: c.get<number>("tMaxPredictMs", 1000),
        debounceMs: c.get<number>("debounceMs", 150),
        maxLineSuffix: c.get<number>("maxLineSuffix", 8),
        auto: c.get<boolean>("auto", true),
        maxCacheKeys: c.get<number>("maxCacheKeys", 250),
        statusBar: c.get<boolean>("statusBar", true),
        statusBarTimings: c.get<boolean>("statusBarTimings", false),
        ringNChunks: c.get<number>("ringNChunks", 16),
        prefetch: c.get<boolean>("prefetch", false),
        multilineCompletions: c.get<boolean>("multilineCompletions", true),
    };
}
