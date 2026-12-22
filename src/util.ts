import type * as vscode from "vscode";

export interface FimContext {
    prefixLines: string[];
    suffixLines: string[];
    linePrefix: string;
    lineSuffix: string;
    inputPrefix: string;
    inputSuffix: string;
    prompt: string;
    spacesToRemove: number;
    nIndent: number;
}

export const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// strip trailing slashes and known inference path suffixes so the client can append any route.
export function normalizeEndpoint(raw: string): string {
    let e = raw.trim().replace(/\/+$/, "");
    e = e.replace(/\/(v1\/chat\/completions|v1\/completions|v1|infill)$/, "");
    return e.replace(/\/+$/, "");
}

export function getPrefixLines(document: vscode.TextDocument, position: vscode.Position, n: number): string[] {
    const start = Math.max(0, position.line - n);
    const lines: string[] = [];
    for (let i = start; i < position.line; i++) lines.push(document.lineAt(i).text);
    return lines;
}

export function getSuffixLines(document: vscode.TextDocument, position: vscode.Position, n: number): string[] {
    const end = Math.min(document.lineCount, position.line + 1 + n);
    const lines: string[] = [];
    for (let i = position.line + 1; i < end; i++) lines.push(document.lineAt(i).text);
    return lines;
}

export function removeTrailingNewlines(lines: string[]): void {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
}

export function clampLines(lines: string[], multiline: boolean): void {
    if (!multiline && lines.length > 1) lines.splice(1);
}

export function isOnlySpaces(s: string): boolean {
    return /^[ \t]*$/.test(s);
}

export function removeLeadingSpaces(s: string, n: number): string {
    let i = 0;
    while (i < s.length && i < n && (s[i] === " " || s[i] === "\t")) i++;
    return s.slice(i);
}

export function buildFimContext(
    document: vscode.TextDocument,
    position: vscode.Position,
    nPrefix: number,
    nSuffix: number,
): FimContext {
    const lineText = document.lineAt(position.line).text;
    const linePrefix = lineText.slice(0, position.character);
    const lineSuffix = lineText.slice(position.character);
    const prefixLines = getPrefixLines(document, position, nPrefix);
    const suffixLines = getSuffixLines(document, position, nSuffix);
    const inputPrefix = prefixLines.length ? prefixLines.join("\n") + "\n" : "";
    const inputSuffix = suffixLines.length
        ? lineSuffix + "\n" + suffixLines.join("\n") + "\n"
        : lineSuffix + "\n";
    const nIndent = lineText.length - lineText.trimStart().length;

    let prompt = linePrefix;
    let spacesToRemove = 0;
    if (isOnlySpaces(prompt)) {
        spacesToRemove = linePrefix.length;
        prompt = "";
    }
    return {
        prefixLines,
        suffixLines,
        linePrefix,
        lineSuffix,
        inputPrefix,
        inputSuffix,
        prompt,
        spacesToRemove,
        nIndent,
    };
}

// simulate accepting `accepted` in full and derive the exact context for the next trigger.
export function buildPrefetchContext(ctx: FimContext, accepted: string, nPrefix: number): FimContext {
    const inserted = removeLeadingSpaces(accepted, ctx.spacesToRemove);
    const accLines = inserted.split(/\r?\n/);
    const nextPrefixLines = [...ctx.prefixLines];
    let nextLinePrefix: string;
    if (accLines.length === 1) {
        nextLinePrefix = ctx.linePrefix + accLines[0];
    } else {
        nextPrefixLines.push(ctx.linePrefix + accLines[0]);
        for (let i = 1; i < accLines.length - 1; i++) nextPrefixLines.push(accLines[i]);
        nextLinePrefix = accLines[accLines.length - 1];
    }
    const trimmedPrefixLines = nPrefix > 0 ? nextPrefixLines.slice(-nPrefix) : [];
    const inputPrefix = trimmedPrefixLines.length ? trimmedPrefixLines.join("\n") + "\n" : "";
    const nextFullLine = nextLinePrefix + ctx.lineSuffix;
    const nIndent = nextFullLine.length - nextFullLine.trimStart().length;

    let prompt = nextLinePrefix;
    let spacesToRemove = 0;
    if (isOnlySpaces(prompt)) {
        spacesToRemove = nextLinePrefix.length;
        prompt = "";
    }
    return {
        prefixLines: trimmedPrefixLines,
        suffixLines: ctx.suffixLines,
        linePrefix: nextLinePrefix,
        lineSuffix: ctx.lineSuffix,
        inputPrefix,
        inputSuffix: ctx.inputSuffix,
        prompt,
        spacesToRemove,
        nIndent,
    };
}

function linesMatchDocument(
    lines: string[],
    document: vscode.TextDocument,
    startLine: number,
): boolean {
    if (startLine + lines.length > document.lineCount) return false;
    return lines.every((v, i) => v === document.lineAt(startLine + i).text);
}

// drop suggestions that repeat text already present around the cursor.
export function shouldDiscardSuggestion(
    suggestionLines: string[],
    document: vscode.TextDocument,
    position: vscode.Position,
    linePrefix: string,
    lineSuffix: string,
    spacesToRemove = 0,
): boolean {
    if (suggestionLines.length === 0) return true;
    if (suggestionLines.length === 1 && suggestionLines[0].trim() === "") return true;
    if (position.line >= document.lineCount - 1) return false;

    if (
        suggestionLines.length > 1 &&
        (suggestionLines[0].trim() === "" || suggestionLines[0].trim() === lineSuffix.trim()) &&
        linesMatchDocument(suggestionLines.slice(1), document, position.line + 1)
    ) return true;

    const firstEffective = removeLeadingSpaces(suggestionLines[0], spacesToRemove);
    if (suggestionLines.length === 1 && firstEffective === lineSuffix) return true;

    let firstNonEmpty = position.line + 1;
    while (firstNonEmpty < document.lineCount && document.lineAt(firstNonEmpty).text.trim() === "") firstNonEmpty++;
    if (firstNonEmpty >= document.lineCount) return false;

    if (linePrefix + firstEffective === document.lineAt(firstNonEmpty).text) {
        if (suggestionLines.length === 1) return true;
        if (
            suggestionLines.length === 2 &&
            firstNonEmpty + 1 < document.lineCount &&
            suggestionLines[1] === document.lineAt(firstNonEmpty + 1).text.slice(0, suggestionLines[1].length)
        ) return true;
        if (
            suggestionLines.length > 2 &&
            linesMatchDocument(suggestionLines.slice(1), document, firstNonEmpty + 1)
        ) return true;
    }
    return false;
}

// if the suggestion already covers what's on the rest of the line, trim accordingly.
export function trimSuggestion(suggestionLines: string[], lineSuffix: string): string {
    if (lineSuffix.trim() !== "") {
        if (suggestionLines[0].endsWith(lineSuffix)) return suggestionLines[0].slice(0, -lineSuffix.length);
        if (suggestionLines.length > 1) return suggestionLines[0];
    }
    return suggestionLines.join("\n");
}
