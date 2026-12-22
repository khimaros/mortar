import test from "node:test";
import assert from "node:assert/strict";
import {
    buildFimContext,
    buildPrefetchContext,
    clampLines,
    normalizeEndpoint,
    shouldDiscardSuggestion,
    trimSuggestion,
} from "../out/util.js";

function makeDoc(lines) {
    return {
        lineCount: lines.length,
        lineAt(i) {
            if (i < 0 || i >= lines.length) {
                throw new RangeError(`Illegal value for line: ${i}`);
            }
            return { text: lines[i] };
        },
    };
}

test("normalizeEndpoint strips /infill, /v1, /v1/completions, and /v1/chat/completions", () => {
    assert.equal(normalizeEndpoint("http://localhost:7860/"), "http://localhost:7860");
    assert.equal(normalizeEndpoint("http://localhost:7860/v1/"), "http://localhost:7860");
    assert.equal(normalizeEndpoint("http://localhost:7860/infill"), "http://localhost:7860");
    assert.equal(normalizeEndpoint("http://localhost:7860/v1/completions"), "http://localhost:7860");
    assert.equal(normalizeEndpoint("http://localhost:7860/v1/chat/completions/"), "http://localhost:7860");
});

test("shouldDiscardSuggestion does not crash near end of file", () => {
    const doc = makeDoc(["function f() {", "    ", "}"]);
    // suggestion has more lines than remain in the document
    assert.doesNotThrow(() => {
        shouldDiscardSuggestion(["", "}", "extra1", "extra2"], doc, { line: 1, character: 4 }, "    ", "");
    });
    // firstNonEmpty is the last line of the document
    const doc2 = makeDoc(["const a = 1;", "const b = 2;"]);
    assert.doesNotThrow(() => {
        shouldDiscardSuggestion(["const b = 2;", "const c = 3;"], doc2, { line: 0, character: 0 }, "", "");
    });
});

test("shouldDiscardSuggestion discards duplicate indented lines when cursor is on indented blank line", () => {
    const doc = makeDoc(["function f() {", "    ", "    return 1;", "}"]);
    // model returns leading spaces matching linePrefix; without spacesToRemove handling,
    // linePrefix + suggestionLines[0] would be 8 spaces and fail to match line 2.
    assert.equal(
        shouldDiscardSuggestion(["    return 1;"], doc, { line: 1, character: 4 }, "    ", "", 4),
        true,
    );
});

test("buildFimContext avoids phantom leading newline on line 0", () => {
    const doc = makeDoc(["const x = ", "return x;"]);
    const ctx = buildFimContext(doc, { line: 0, character: 10 }, 256, 64);
    assert.equal(ctx.inputPrefix, "");
    assert.equal(ctx.prompt, "const x = ");
    assert.equal(ctx.inputSuffix, "\nreturn x;\n");
});

test("buildPrefetchContext trims prefix to nPrefix and avoids double indentation", () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line${i}`);
    const doc = makeDoc(lines);
    const pos = { line: 280, character: 4 };
    // simulate indented blank line at line 280
    lines[280] = "    ";
    const ctx = buildFimContext(doc, pos, 256, 64);
    const accepted = "    const a = 1;\n    const b = 2;";
    const next = buildPrefetchContext(ctx, accepted, 256);

    const nextPrefixLineCount = next.inputPrefix.slice(0, -1).split("\n").length;
    assert.equal(nextPrefixLineCount, 256, "prefetch prefix must be trimmed to nPrefix");
    assert.ok(
        next.inputPrefix.endsWith("    const a = 1;\n"),
        `expected single indent (4 spaces), got tail: ${JSON.stringify(next.inputPrefix.slice(-30))}`,
    );
    assert.equal(next.prompt, "    const b = 2;");
});

test("buildPrefetchContext normalizes whitespace-only trailing line to empty prompt", () => {
    const doc = makeDoc(["function f() {", "    ", "}"]);
    const ctx = buildFimContext(doc, { line: 1, character: 4 }, 256, 64);
    const next = buildPrefetchContext(ctx, "    const a = 1;\n    ", 256);
    assert.equal(next.prompt, "");
    assert.equal(next.linePrefix, "    ");
    assert.equal(next.nIndent, 4);
});

test("trimSuggestion trims matching line suffix", () => {
    assert.equal(trimSuggestion(["foo(bar);", "second"], ");"), "foo(bar");
});

test("clampLines limits suggestions to a single line when multiline is false", () => {
    const multi = ["const a = 1;", "const b = 2;", "const c = 3;"];
    clampLines(multi, true);
    assert.deepEqual(multi, ["const a = 1;", "const b = 2;", "const c = 3;"]);

    const single = ["const a = 1;", "const b = 2;", "const c = 3;"];
    clampLines(single, false);
    assert.deepEqual(single, ["const a = 1;"]);
});
