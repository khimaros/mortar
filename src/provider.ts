import * as vscode from "vscode";
import { Config } from "./config";
import { FimClient } from "./client";
import { LruCache } from "./cache";
import { StatusBar } from "./statusbar";
import { ContextRing, safeChunkFilename } from "./context";
import {
    FimContext,
    buildFimContext,
    buildPrefetchContext,
    clampLines,
    delay,
    removeLeadingSpaces,
    removeTrailingNewlines,
    shouldDiscardSuggestion,
    trimSuggestion,
} from "./util";

const SINGLE_LINE_STOPS = ["\n", "\r\n"];

export class FimProvider implements vscode.InlineCompletionItemProvider {
    private cache: LruCache;
    private inflight = false;
    private prefetchAc: AbortController | undefined;
    private errorNotified = false;
    forceNext = false;

    constructor(
        private cfg: Config,
        private client: FimClient,
        private statusbar: StatusBar,
        private ring: ContextRing,
    ) {
        this.cache = new LruCache(cfg.maxCacheKeys);
    }

    update(cfg: Config): void {
        this.cfg = cfg;
        this.cache = new LruCache(cfg.maxCacheKeys);
        this.errorNotified = false;
        this.cancelPrefetch();
    }

    dispose(): void {
        this.cancelPrefetch();
    }

    private cancelPrefetch(): void {
        if (this.prefetchAc) {
            this.prefetchAc.abort();
            this.prefetchAc = undefined;
        }
    }

    provideInlineCompletionItems = async (
        document: vscode.TextDocument,
        position: vscode.Position,
        context: vscode.InlineCompletionContext,
        token: vscode.CancellationToken,
    ): Promise<vscode.InlineCompletionItem[] | null> => {
        const isAuto = context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic;
        const force = !isAuto && this.forceNext;
        if (force) this.forceNext = false;
        if (isAuto && !this.cfg.auto) return null;

        if (isAuto && this.cfg.debounceMs > 0) {
            await delay(this.cfg.debounceMs);
            if (token.isCancellationRequested) return null;
        }

        while (this.inflight) {
            await delay(30);
            if (token.isCancellationRequested) return null;
        }

        const ctx = buildFimContext(document, position, this.cfg.nPrefix, this.cfg.nSuffix);
        if (isAuto && ctx.lineSuffix.length > this.cfg.maxLineSuffix) return null;

        this.inflight = true;
        this.cancelPrefetch();
        try {
            let completions: string[] | undefined;
            if (!force) {
                completions = this.cache.lookupWithPromptPrefix(ctx.inputPrefix, ctx.inputSuffix, ctx.prompt);
            }

            if (!completions) {
                if (token.isCancellationRequested) return null;
                const fetched = await this.fetchCompletion(document, ctx, isAuto, token);
                if (!fetched) return null;
                if (!fetched.length) return [];
                completions = fetched;
            }

            const accepted = this.filterCompletions(completions, document, position, ctx);
            if (!accepted.length) {
                this.statusbar.showEmpty();
                return [];
            }

            this.cache.put(LruCache.hash(ctx.inputPrefix, ctx.inputSuffix, ctx.prompt), accepted);
            if (this.cfg.prefetch && accepted[0]) {
                this.prefetchAfter(document, ctx, accepted[0]);
            }

            return accepted.map((text) => {
                const item = new vscode.InlineCompletionItem(
                    removeLeadingSpaces(text, ctx.spacesToRemove),
                    new vscode.Range(position, position),
                );
                if (this.cfg.auto) {
                    item.command = { command: "editor.action.inlineSuggest.trigger", title: "" };
                }
                return item;
            });
        } finally {
            this.inflight = false;
        }
    };

    private async fetchCompletion(
        document: vscode.TextDocument,
        ctx: FimContext,
        isAuto: boolean,
        token: vscode.CancellationToken,
    ): Promise<string[] | null> {
        const ac = new AbortController();
        const sub = token.onCancellationRequested(() => ac.abort());
        this.statusbar.showThinking();
        try {
            const inputExtra = this.ring.snapshot(safeChunkFilename(document.uri));
            const stop = this.cfg.multilineCompletions ? undefined : SINGLE_LINE_STOPS;
            const data = await this.client.getCompletion(
                {
                    inputPrefix: ctx.inputPrefix,
                    inputSuffix: ctx.inputSuffix,
                    prompt: ctx.prompt,
                    linePrefix: ctx.linePrefix,
                    nIndent: ctx.nIndent || undefined,
                    inputExtra,
                    stop,
                },
                ac.signal,
            );
            this.errorNotified = false;
            if (!data || !data.content) {
                this.statusbar.showEmpty();
                return [];
            }
            this.statusbar.showDone(data.predictedMs, data.predictedN, data.protocol);
            return [data.content];
        } catch (err: any) {
            if (err?.name === "AbortError") {
                this.statusbar.showIdle();
                return null;
            }
            console.error("mortar: completion error", err);
            const msg = err?.message ?? "error fetching completion";
            this.statusbar.showError(msg);
            if (!isAuto || !this.errorNotified) {
                this.errorNotified = true;
                vscode.window.showWarningMessage(`Mortar: ${msg}`);
            }
            return [];
        } finally {
            sub.dispose();
        }
    }

    private filterCompletions(
        completions: string[],
        document: vscode.TextDocument,
        position: vscode.Position,
        ctx: FimContext,
    ): string[] {
        const accepted: string[] = [];
        for (const c of completions) {
            const lines = c.split(/\r?\n/);
            removeTrailingNewlines(lines);
            clampLines(lines, this.cfg.multilineCompletions);
            if (shouldDiscardSuggestion(lines, document, position, ctx.linePrefix, ctx.lineSuffix, ctx.spacesToRemove)) {
                continue;
            }
            accepted.push(trimSuggestion(lines, ctx.lineSuffix));
        }
        return accepted;
    }

    // speculatively fetch the completion that would come next if the user accepts
    // `accepted` in full, and stash it in the cache so the re-trigger is instant.
    private prefetchAfter(document: vscode.TextDocument, ctx: FimContext, accepted: string): void {
        const next = buildPrefetchContext(ctx, accepted, this.cfg.nPrefix);
        const key = LruCache.hash(next.inputPrefix, next.inputSuffix, next.prompt);
        if (this.cache.get(key)) return;

        const ac = new AbortController();
        this.prefetchAc = ac;
        const inputExtra = this.ring.snapshot(safeChunkFilename(document.uri));
        const stop = this.cfg.multilineCompletions ? undefined : SINGLE_LINE_STOPS;
        this.client.getCompletion(
            {
                inputPrefix: next.inputPrefix,
                inputSuffix: next.inputSuffix,
                prompt: next.prompt,
                linePrefix: next.linePrefix,
                nIndent: next.nIndent || undefined,
                inputExtra,
                stop,
            },
            ac.signal,
        ).then((data) => {
            if (!data || !data.content) return;
            this.cache.put(key, [data.content]);
        }).catch(() => {
            // best-effort background prefetch
        }).finally(() => {
            if (this.prefetchAc === ac) this.prefetchAc = undefined;
        });
    }
}
