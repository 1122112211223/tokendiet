import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";

const COMMANDS = {
  scan: "tokendiet.scanCurrentWorkspace",
  pack: "tokendiet.packContext",
  savings: "tokendiet.showSavings"
} as const;

const SAVINGS_KEY_PREFIX = "tokendiet.savings.";

interface ScanResult {
  root: string;
  task: string;
  budget: number;
  scannedFiles: number;
  scannedTokens: number;
  selectedTokens: number;
  selected: Array<{ path: string; tokens: number; score: number; reasons: string[] }>;
  skippedBinary: number;
}

interface SavingsRecord {
  workspaceName: string;
  workspaceUri: string;
  task: string;
  budget: number;
  scannedFiles: number;
  selectedFiles: number;
  scannedTokens: number;
  selectedTokens: number;
  reductionPercent: number;
  measuredAt: string;
}

interface CliInvocation {
  command: string;
  prefixArguments: string[];
  source: string;
}

interface ProcessResult {
  stdout: string;
  stderr: string;
}

interface TaskRequest {
  folder: vscode.WorkspaceFolder;
  task: string;
  budget: number;
}

let output: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let extensionContext: vscode.ExtensionContext;
let latestSavings: SavingsRecord | undefined;

export function activate(context: vscode.ExtensionContext): void {
  extensionContext = context;
  output = vscode.window.createOutputChannel("TokenDiet");
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = COMMANDS.savings;
  statusBar.name = "TokenDiet savings";
  statusBar.text = "$(pulse) TokenDiet";
  statusBar.tooltip = "Run TokenDiet to measure workspace context savings";
  statusBar.show();

  context.subscriptions.push(
    output,
    statusBar,
    vscode.commands.registerCommand(COMMANDS.scan, scanCurrentWorkspace),
    vscode.commands.registerCommand(COMMANDS.pack, packContext),
    vscode.commands.registerCommand(COMMANDS.savings, showSavings),
    vscode.workspace.onDidChangeWorkspaceFolders(refreshStatusFromWorkspace)
  );

  refreshStatusFromWorkspace();
}

export function deactivate(): void {
  // VS Code disposes everything registered in ExtensionContext.subscriptions.
}

async function scanCurrentWorkspace(): Promise<void> {
  const request = await collectTaskRequest("Scan Current Workspace");
  if (!request) return;

  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `TokenDiet: scanning ${request.folder.name}`,
        cancellable: true
      },
      async (_progress, cancellation) => runScan(request, cancellation)
    );

    const savings = await saveSavings(request.folder, result);
    writeSavingsToOutput(savings, result.skippedBinary);
    output.show(true);

    const choice = await vscode.window.showInformationMessage(
      `TokenDiet can reduce this task from ${formatNumber(result.scannedTokens)} to ${formatNumber(result.selectedTokens)} estimated tokens (${savings.reductionPercent.toFixed(1)}% saved).`,
      "Pack context",
      "Show output"
    );
    if (choice === "Pack context") {
      await vscode.commands.executeCommand(COMMANDS.pack);
    } else if (choice === "Show output") {
      output.show(true);
    }
  } catch (error) {
    handleError("scan the workspace", error);
  }
}

async function packContext(): Promise<void> {
  const request = await collectTaskRequest("Pack Context");
  if (!request) return;

  const outputUri = await vscode.window.showSaveDialog({
    title: "Save TokenDiet context pack",
    defaultUri: vscode.Uri.joinPath(request.folder.uri, "tokendiet-context.md"),
    filters: { Markdown: ["md"] },
    saveLabel: "Create context pack"
  });
  if (!outputUri) return;

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `TokenDiet: packing context for ${request.folder.name}`,
        cancellable: true
      },
      async (progress, cancellation) => {
        progress.report({ message: "Measuring savings" });
        const scan = await runScan(request, cancellation);
        const savings = await saveSavings(request.folder, scan);
        writeSavingsToOutput(savings, scan.skippedBinary);

        progress.report({ message: "Writing Markdown context pack" });
        await runCli(
          request.folder.uri.fsPath,
          [
            "pack",
            ".",
            "--task",
            request.task,
            "--budget",
            String(request.budget),
            "--output",
            outputUri.fsPath
          ],
          cancellation
        );
      }
    );

    output.appendLine(`[pack] Context pack written to ${outputUri.fsPath}`);
    const document = await vscode.workspace.openTextDocument(outputUri);
    await vscode.window.showTextDocument(document, { preview: false });
    void vscode.window.showInformationMessage("TokenDiet context pack is ready.");
  } catch (error) {
    handleError("pack workspace context", error);
  }
}

async function showSavings(): Promise<void> {
  const folder = await chooseWorkspaceFolder("Show TokenDiet savings for which workspace?");
  if (!folder) return;

  const record = savingsFor(folder);
  if (!record) {
    const choice = await vscode.window.showInformationMessage(
      `No TokenDiet measurement exists for ${folder.name} yet.`,
      "Scan workspace"
    );
    if (choice === "Scan workspace") {
      await vscode.commands.executeCommand(COMMANDS.scan);
    }
    return;
  }

  writeSavingsToOutput(record);
  output.show(true);
  void vscode.window.showInformationMessage(
    `TokenDiet saved ${formatNumber(record.scannedTokens - record.selectedTokens)} estimated tokens (${record.reductionPercent.toFixed(1)}%) for the latest ${record.workspaceName} scan.`
  );
}

async function collectTaskRequest(title: string): Promise<TaskRequest | undefined> {
  const folder = await chooseWorkspaceFolder(`${title}: choose a workspace`);
  if (!folder) return undefined;

  const task = await vscode.window.showInputBox({
    title: `TokenDiet: ${title}`,
    prompt: "Describe the exact coding task Codex or Claude Code should solve",
    placeHolder: "e.g. Fix duplicate charges in the payment retry flow",
    ignoreFocusOut: true,
    validateInput: (value) => value.trim() ? undefined : "A task description is required"
  });
  if (task === undefined) return undefined;

  const configuredBudget = vscode.workspace
    .getConfiguration("tokendiet", folder.uri)
    .get<number>("tokenBudget", 8000);
  const budgetText = await vscode.window.showInputBox({
    title: "TokenDiet: context budget",
    prompt: "Maximum estimated tokens to include",
    value: String(configuredBudget),
    ignoreFocusOut: true,
    validateInput: validateBudget
  });
  if (budgetText === undefined) return undefined;

  return { folder, task: task.trim(), budget: Number(budgetText) };
}

async function chooseWorkspaceFolder(placeHolder: string): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) {
    void vscode.window.showWarningMessage("Open a folder or workspace before running TokenDiet.");
    return undefined;
  }
  if (folders.length === 1) return folders[0];

  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder
    })),
    { title: "TokenDiet", placeHolder, ignoreFocusOut: true }
  );
  return picked?.folder;
}

function validateBudget(value: string): string | undefined {
  const budget = Number(value);
  if (!Number.isInteger(budget) || budget < 100) return "Enter an integer of at least 100";
  return undefined;
}

async function runScan(request: TaskRequest, cancellation: vscode.CancellationToken): Promise<ScanResult> {
  const processResult = await runCli(
    request.folder.uri.fsPath,
    ["scan", ".", "--task", request.task, "--budget", String(request.budget), "--json"],
    cancellation
  );
  return parseScanResult(processResult.stdout);
}

async function runCli(
  workspaceRoot: string,
  arguments_: string[],
  cancellation: vscode.CancellationToken
): Promise<ProcessResult> {
  const invocation = await resolveCli(workspaceRoot);
  const visibleArguments = hideTaskValue(arguments_);
  const isMachineReadableScan = arguments_.includes("--json");
  output.appendLine("");
  output.appendLine(`[cli] ${invocation.source}`);
  output.appendLine(`$ tokendiet ${visibleArguments.join(" ")}`);

  return new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(invocation.command, [...invocation.prefixArguments, ...arguments_], {
      cwd: workspaceRoot,
      env: { ...process.env, NO_COLOR: "1" },
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const cancellationSubscription = cancellation.onCancellationRequested(() => {
      child.kill();
      if (!settled) {
        settled = true;
        reject(new vscode.CancellationError());
      }
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      output.append(chunk);
    });
    child.on("error", (error) => {
      cancellationSubscription.dispose();
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("close", (code, signal) => {
      cancellationSubscription.dispose();
      if (settled) return;
      settled = true;
      if (cancellation.isCancellationRequested) {
        reject(new vscode.CancellationError());
        return;
      }
      if (code !== 0) {
        const reason = stderr.trim() || `TokenDiet exited with code ${String(code)}${signal ? ` (${signal})` : ""}`;
        reject(new Error(reason));
        return;
      }
      if (stdout.trim() && !isMachineReadableScan) output.append(stdout);
      resolve({ stdout, stderr });
    });
  });
}

async function resolveCli(workspaceRoot: string): Promise<CliInvocation> {
  const binaryName = process.platform === "win32" ? "tokendiet.cmd" : "tokendiet";
  const workspaceBinary = path.join(workspaceRoot, "node_modules", ".bin", binaryName);
  if (process.platform !== "win32" && await isAccessible(workspaceBinary)) {
    return { command: workspaceBinary, prefixArguments: [], source: "workspace node_modules/.bin/tokendiet" };
  }

  // Windows .cmd launchers require a shell. Resolve the same package entry point
  // and run it with Node so task text always remains a discrete process argument.
  const workspacePackageCli = await resolveWorkspacePackageCli(workspaceRoot);
  if (workspacePackageCli) {
    return {
      command: process.execPath,
      prefixArguments: [workspacePackageCli],
      source: "workspace node_modules/.bin/tokendiet (resolved package entry)"
    };
  }

  const developmentCli = path.resolve(extensionContext.extensionPath, "..", "..", "dist", "cli.js");
  if (await isAccessible(developmentCli)) {
    return { command: process.execPath, prefixArguments: [developmentCli], source: "TokenDiet repository dist/cli.js" };
  }

  const packageName = vscode.workspace.getConfiguration("tokendiet").get<string>("npxPackage", "tokendiet-ai").trim();
  if (!packageName) throw new Error("The tokendiet.npxPackage setting cannot be empty.");
  const npxCli = await resolveNpxCli();
  if (npxCli) {
    return {
      command: process.execPath,
      prefixArguments: [npxCli, "--yes", packageName],
      source: `npx ${packageName} (workspace-local CLI and repository dist were not found)`
    };
  }
  if (process.platform === "win32") {
    throw new Error("Could not locate npx without using a command shell. Install TokenDiet in this workspace with npm install --save-dev tokendiet-ai.");
  }
  return {
    command: "npx",
    prefixArguments: ["--yes", packageName],
    source: `npx ${packageName} (workspace-local CLI and repository dist were not found)`
  };
}

async function resolveWorkspacePackageCli(workspaceRoot: string): Promise<string | undefined> {
  const packageRoot = path.join(workspaceRoot, "node_modules", "tokendiet-ai");
  try {
    const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const relativeEntry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.tokendiet;
    if (!relativeEntry) return undefined;
    const entry = path.resolve(packageRoot, relativeEntry);
    return await isAccessible(entry, false) ? entry : undefined;
  } catch {
    return undefined;
  }
}

async function resolveNpxCli(): Promise<string | undefined> {
  const executableDirectory = path.dirname(process.execPath);
  const candidates = [
    path.join(executableDirectory, "node_modules", "npm", "bin", "npx-cli.js"),
    path.resolve(executableDirectory, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js")
  ];

  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const launcher = path.join(directory, process.platform === "win32" ? "npx.cmd" : "npx");
    try {
      const resolvedLauncher = await realpath(launcher);
      if (resolvedLauncher.endsWith(".js")) candidates.push(resolvedLauncher);
      candidates.push(path.join(directory, "node_modules", "npm", "bin", "npx-cli.js"));
      candidates.push(path.resolve(directory, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"));
    } catch {
      // This PATH entry does not contain npx.
    }
  }

  for (const candidate of candidates) {
    if (await isAccessible(candidate, false)) return candidate;
  }
  return undefined;
}

async function isAccessible(file: string, executable = true): Promise<boolean> {
  try {
    await access(file, executable && process.platform !== "win32" ? fsConstants.X_OK : fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function parseScanResult(stdout: string): ScanResult {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("TokenDiet did not return a JSON scan result.");

  let value: unknown;
  try {
    value = JSON.parse(stdout.slice(start, end + 1));
  } catch (error) {
    throw new Error(`Could not parse TokenDiet scan output: ${errorMessage(error)}`);
  }
  if (!isScanResult(value)) throw new Error("TokenDiet returned an unsupported scan result.");
  return value;
}

function isScanResult(value: unknown): value is ScanResult {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ScanResult>;
  return typeof candidate.root === "string"
    && typeof candidate.task === "string"
    && typeof candidate.budget === "number"
    && typeof candidate.scannedFiles === "number"
    && typeof candidate.scannedTokens === "number"
    && typeof candidate.selectedTokens === "number"
    && Array.isArray(candidate.selected)
    && typeof candidate.skippedBinary === "number";
}

async function saveSavings(folder: vscode.WorkspaceFolder, result: ScanResult): Promise<SavingsRecord> {
  const reductionPercent = result.scannedTokens > 0
    ? Math.max(0, 100 - result.selectedTokens / result.scannedTokens * 100)
    : 0;
  const record: SavingsRecord = {
    workspaceName: folder.name,
    workspaceUri: folder.uri.toString(),
    task: result.task,
    budget: result.budget,
    scannedFiles: result.scannedFiles,
    selectedFiles: result.selected.length,
    scannedTokens: result.scannedTokens,
    selectedTokens: result.selectedTokens,
    reductionPercent,
    measuredAt: new Date().toISOString()
  };
  latestSavings = record;
  await extensionContext.workspaceState.update(savingsKey(folder), record);
  renderStatus(record);
  return record;
}

function savingsFor(folder: vscode.WorkspaceFolder): SavingsRecord | undefined {
  if (latestSavings?.workspaceUri === folder.uri.toString()) return latestSavings;
  return extensionContext.workspaceState.get<SavingsRecord>(savingsKey(folder));
}

function savingsKey(folder: vscode.WorkspaceFolder): string {
  return `${SAVINGS_KEY_PREFIX}${folder.uri.toString()}`;
}

function refreshStatusFromWorkspace(): void {
  const firstFolder = vscode.workspace.workspaceFolders?.[0];
  const record = firstFolder ? savingsFor(firstFolder) : undefined;
  if (record) {
    latestSavings = record;
    renderStatus(record);
  } else {
    statusBar.text = "$(pulse) TokenDiet";
    statusBar.tooltip = "Run TokenDiet to measure workspace context savings";
  }
}

function renderStatus(record: SavingsRecord): void {
  statusBar.text = `$(pulse) TokenDiet ↓${record.reductionPercent.toFixed(1)}%`;
  statusBar.tooltip = `${record.workspaceName}: ${formatNumber(record.scannedTokens)} → ${formatNumber(record.selectedTokens)} estimated tokens\nClick to show the full report.`;
}

function writeSavingsToOutput(record: SavingsRecord, skippedBinary?: number): void {
  output.appendLine("");
  output.appendLine(`TokenDiet savings — ${record.workspaceName}`);
  output.appendLine(`Task: ${record.task}`);
  output.appendLine(`Context: ${formatNumber(record.scannedTokens)} → ${formatNumber(record.selectedTokens)} estimated tokens`);
  output.appendLine(`Reduction: ${record.reductionPercent.toFixed(1)}%`);
  output.appendLine(`Files: ${record.selectedFiles}/${record.scannedFiles}`);
  output.appendLine(`Budget: ${formatNumber(record.budget)}`);
  if (skippedBinary !== undefined) output.appendLine(`Skipped binary/generated: ${skippedBinary}`);
  output.appendLine(`Measured: ${new Date(record.measuredAt).toLocaleString()}`);
}

function hideTaskValue(arguments_: string[]): string[] {
  const outputArguments: string[] = [];
  for (let index = 0; index < arguments_.length; index++) {
    const argument = arguments_[index];
    if (argument === undefined) continue;
    outputArguments.push(argument);
    if (argument === "--task" && index + 1 < arguments_.length) {
      outputArguments.push("<task>");
      index++;
    }
  }
  return outputArguments;
}

function handleError(action: string, error: unknown): void {
  if (error instanceof vscode.CancellationError) {
    output.appendLine(`[cancelled] TokenDiet did not ${action}.`);
    return;
  }
  const message = errorMessage(error);
  output.appendLine(`[error] ${message}`);
  output.show(true);
  void vscode.window.showErrorMessage(
    `TokenDiet could not ${action}: ${message}`,
    "Open setup guide"
  ).then((choice) => {
    if (choice === "Open setup guide") {
      void vscode.env.openExternal(vscode.Uri.parse("https://github.com/1122112211223/tokendiet#readme"));
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString();
}
