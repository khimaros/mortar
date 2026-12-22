"use strict";

const vscode = require("vscode");

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForInfill(serverUrl, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await fetch(`${serverUrl}/status`);
        const data = await res.json();
        if (data.infillCount > 0) return;
        await sleep(100);
    }
    throw new Error("timed out waiting for mortar /infill request");
}

async function run() {
    const filePath = process.env.MORTAR_CAPTURE_FILE;
    const secondaryPath = process.env.MORTAR_CAPTURE_SECONDARY;
    const line = Number(process.env.MORTAR_CAPTURE_LINE || "0");
    const col = Number(process.env.MORTAR_CAPTURE_COL || "0");
    const serverUrl = process.env.MORTAR_CAPTURE_SERVER;

    if (!filePath || !serverUrl) {
        throw new Error("missing MORTAR_CAPTURE_FILE or MORTAR_CAPTURE_SERVER");
    }

    // close bottom panel and right auxiliary sidebar so the editor has full width.
    await vscode.commands.executeCommand("workbench.action.closePanel");
    await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");

    if (secondaryPath) {
        const secDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(secondaryPath));
        await vscode.window.showTextDocument(secDoc, { preview: false });
    }

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const editor = await vscode.window.showTextDocument(doc, { preview: false });

    const ext = vscode.extensions.getExtension("khimaros.mortar");
    if (ext && !ext.isActive) {
        await ext.activate();
    }

    await vscode.commands.executeCommand("workbench.view.explorer");
    await vscode.commands.executeCommand("workbench.files.action.showActiveFileInExplorer");
    await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");

    // place cursor at the FIM gap while keeping horizontal scroll at column 0.
    const pos = new vscode.Position(line, col);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenter);
    await sleep(700);

    await vscode.commands.executeCommand("mortar.triggerCompletion");
    await waitForInfill(serverUrl, 10000);
    await sleep(900);

    const cap = await fetch(`${serverUrl}/capture`, { method: "POST" });
    if (!cap.ok) {
        throw new Error(`capture failed: ${cap.status} ${await cap.text()}`);
    }
}

module.exports = { run };
