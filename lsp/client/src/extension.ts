import * as path from "path";
import * as vscode from "vscode";
import { exec } from "child_process";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";
import * as fs from "fs";
import { randomBytes } from "crypto";
import { tmpdir } from "os";
import { parse } from "./grammar/lib/parser/parsing";
import { Channel, fsilLexer, Network, Simulation, UseItem, Uses } from "./grammar/lib/lexer/lexing";

interface Node {
  id: number;
  name: string;
  type: string;
  alias?: string;
  mime_type?: string;
  channel_name?: string;
  model?: string;
  arch?: string;
  uid?: string;
  external?: boolean;
  details?: string[];
}

interface Link {
  source: number;
  target: number;
  type?: string;
  alias?: string;
}

interface Stack {
  name: string;
  stacked: boolean;
  sequential: boolean;
  arch?: string;
  models: number[];
}

const default_struct = {
  nodes: [] as Node[],
  links: [] as Link[],
  stacks: [] as Stack[],
};

// Payload values are empty strings when the attribute is not set in the file.
const payloadValue = (token: any): string | undefined => token?.value || undefined;

let outJson = { ...default_struct };
let client: LanguageClient;
let panel: vscode.WebviewPanel;
let terminal: vscode.Terminal | undefined;
let tmpterminal: vscode.Terminal | undefined;
const supportedExtensions = new Set<string>([".dse"]);
const isCodespace = vscode.env.remoteName === "codespaces";
const isRemoteSSH = !!process.env.SSH_CONNECTION; 
let astYamlPath: string = "";
let simulationYamlPath: string = "";
let cdDirPath: string = "";
const checkInterval = 1000;
const timeout = 30000;
const envVars: Record<string, string> = {};
let dseDirPath: string;
const tmpPreBuild = "pre_build_completed";
const tmpPreRun = "pre_run_completed";
const tmpPreClean = "pre_clean_completed";
const tmpPreCleanall = "pre_cleanall_completed";
const tmpSimRun = "sim_run_completed";
const tmpBuild = "build_completed";
const daemonWorkspace = "/var/lib/docker/codespacemount/workspace";

export function activate(context: vscode.ExtensionContext) {
  const diagnosticCollection = vscode.languages.createDiagnosticCollection("dse");
  const referenceError = vscode.window.createTextEditorDecorationType({
    color: new vscode.ThemeColor("editorError.foreground"),
  });
  const taskfileTexts = new Map<string, string>();

  function highlightErrors(editor: vscode.TextEditor) {
    if (editor.document.languageId !== "dse") return;
    const diagnostics = diagnosticCollection.get(editor.document.uri) ?? [];
    editor.setDecorations(referenceError, diagnostics.filter(d => d.code === "unresolved-reference").map(d => d.range));
  }

  function validateDocument(document: vscode.TextDocument) {
    if (document.languageId === "dse") {
      const parsed = parse(document.getText());
      const diagnostics = referenceDiagnostics(document);
      if (Array.isArray(parsed)) {
        for (const diagnostic of parsed) {
          const message = [
            diagnostic.message,
            ...(diagnostic.expectedSyntax ?? []).map((syntax: string) => `Expected syntax: ${syntax}`),
          ].join("\n");
          const range = new vscode.Range(
            diagnostic.range.start.line,
            diagnostic.range.start.character,
            diagnostic.range.end.line,
            diagnostic.range.end.character,
          );
          const editorDiagnostic = new vscode.Diagnostic(range, message, diagnostic.severity);
          editorDiagnostic.code = diagnostic.code;
          editorDiagnostic.source = diagnostic.source;
          diagnostics.push(editorDiagnostic);
        }
      }
      diagnosticCollection.set(document.uri, diagnostics);
      vscode.window.visibleTextEditors.filter(editor => editor.document === document).forEach(highlightErrors);
    }
  }

  context.subscriptions.push(
    diagnosticCollection,
    referenceError,
    vscode.window.onDidChangeVisibleTextEditors(editors => editors.forEach(highlightErrors)),
    vscode.workspace.onDidOpenTextDocument(validateDocument),
    vscode.workspace.onDidChangeTextDocument(({ document }) => validateDocument(document)),
    vscode.workspace.onDidCloseTextDocument(document => diagnosticCollection.delete(document.uri)),
    vscode.languages.registerHoverProvider("dse", {
      provideHover(document, position) {
        const declarations = usesDeclarations(document);
        const variable = workflowVar(document, declarations, position.line);
        if (variable?.range.contains(position)) {
          // Vars missing from the Taskfile are reported as errors instead.
          if (!variable.declared) return;
          const contents = new vscode.MarkdownString();
          if (variable.metadata) contents.appendCodeblock(variable.metadata, "yaml");
          else contents.appendMarkdown(`No metadata available for \`${variable.name}\`.`);
          return new vscode.Hover(contents, variable.range);
        }
        const ref = usesReference(document.lineAt(position.line));
        if (!ref?.range.contains(position)) return;
        const declaration = resolveUse(declarations, ref);
        if (declaration) {
          return new vscode.Hover(new vscode.MarkdownString().appendCodeblock(declaration.source, "dse"), ref.range);
        }
      },
    }),
    vscode.workspace.registerTextDocumentContentProvider("dse-taskfile", {
      provideTextDocumentContent: uri => taskfileTexts.get(uri.toString()),
    }),
    vscode.languages.registerDefinitionProvider("dse", {
      provideDefinition(document, position): vscode.LocationLink[] | undefined {
        const declarations = usesDeclarations(document);
        const ref = usesReference(document.lineAt(position.line));
        if (ref?.range.contains(position)) {
          const entry = resolveUse(declarations, ref);
          return entry && [{ originSelectionRange: ref.range, targetUri: document.uri, targetRange: entry.range }];
        }
        const variable = workflowVar(document, declarations, position.line);
        if (variable?.range.contains(position)) {
          const { taskfile } = variable;
          taskfileTexts.set(taskfile.uri.toString(), taskfile.text);
          return [{ originSelectionRange: variable.range, targetUri: taskfile.uri, targetRange: new vscode.Range(variable.position, variable.position) }];
        }
        const workflow = workflowReference(document, declarations, position.line);
        if (!workflow?.range.contains(position) || !workflow.provider?.taskfile) return;
        const { taskfile } = workflow.provider;
        const target = taskPosition(taskfile.text, workflow.name);
        if (!target) return;
        taskfileTexts.set(taskfile.uri.toString(), taskfile.text);
        return [{ originSelectionRange: workflow.range, targetUri: taskfile.uri, targetRange: new vscode.Range(target, target) }];
      },
    }),
  );
  vscode.workspace.textDocuments.forEach(validateDocument);

  const extPath = vscode.extensions.getExtension("dse.dse")!.extensionPath;

  const switchPanel = (isSideBySide: boolean) => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== "dse") {
      return;
    }
    const document = editor.document;
    const astDagUri = vscode.Uri.file(path.join(extPath, "ast_dag"));

    panel?.dispose();
    const currentPanel = vscode.window.createWebviewPanel(
      "livePreview",
      "DSE Live Preview",
      isSideBySide ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [astDagUri],
      },
    );
    panel = currentPanel;
    currentPanel.webview.html = getPreviewContent(currentPanel.webview, astDagUri);

    const update = () => {
      currentPanel.webview.postMessage(buildPreviewMessage(document.getText()));
    };
    let debounceTimer: NodeJS.Timeout | undefined;
    const subscriptions = [
      // The webview asks for the first render once its script is loaded.
      currentPanel.webview.onDidReceiveMessage((message) => {
        if (message?.type === "ready") {
          update();
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document !== document) {
          return;
        }
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(update, 400);
      }),
    ];
    currentPanel.onDidDispose(() => {
      clearTimeout(debounceTimer);
      subscriptions.forEach((subscription) => subscription.dispose());
    });
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("livePreview.toggle", () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const filePath = editor.document.uri.fsPath;
        const activeFileExt = path.extname(filePath);
        if (supportedExtensions.has(activeFileExt)) {
          if (validateDiagnostics(editor, diagnosticCollection)) {
            switchPanel(false); // Open preview in the active panel
          } else {
            vscode.window.showErrorMessage(
              `This file contains error(s). Please fix them before proceeding.`,
            );
          }
        } else {
          vscode.window.showWarningMessage(
            `File extension ${activeFileExt} is NOT supported.`,
          );
        }
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("livePreview.toggleSideBySide", () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const filePath = editor.document.uri.fsPath;
        const activeFileExt = path.extname(filePath);
        if (supportedExtensions.has(activeFileExt)) {
          if (validateDiagnostics(editor, diagnosticCollection)) {
            switchPanel(true); // Open preview in the side-by-side panel
          } else {
            vscode.window.showErrorMessage(
              `This file contains error(s). Please fix them before proceeding.`,
            );
          }
        } else {
          vscode.window.showWarningMessage(
            `File extension ${activeFileExt} is NOT supported.`,
          );
        }
      }
    }),
  );

  const build_cmd = vscode.commands.registerCommand("Build", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const [filePath, activeFileExt, activeFileName, activeFileDirPath] =
        getActiveFileInfo(editor);
      cdDirPath = isCodespace || isRemoteSSH
        ? activeFileDirPath
        : convertToMntPath(activeFileDirPath.replace(/\\/g, "/"));
      const genSimulationPath = path.join(activeFileDirPath, "out/simulation.yaml");
      const genTaskfilePath = path.join(activeFileDirPath, "out/Taskfile.yml");
      const astJsonPath = path.join(
        activeFileDirPath, 'out',
        activeFileName + ".json",
      );
      const astOutputPath = isCodespace || isRemoteSSH
        ? astJsonPath
        : convertToMntPath(astJsonPath.replace(/\\/g, "/"));
      if (supportedExtensions.has(activeFileExt)) {
        if (validateDiagnostics(editor, diagnosticCollection)) {
          terminal?.sendText(`cd ${cdDirPath}`);
          tmpterminal = terminalSetup(tmpterminal);
          astYamlPath = path.join(activeFileDirPath, 'out', activeFileName + ".yaml");
          astYamlPath = isCodespace || isRemoteSSH
            ? astYamlPath
            : convertToMntPath(astYamlPath.replace(/\\/g, "/"));
          removeFile(astYamlPath);
          removeFile(genTaskfilePath);
          removeFile(genSimulationPath);

          //if 'pre_build.sh' is present it gets executed first.
          const execFile = "pre_build.sh";
          const tmpPath: string = path.join(tmpdir(), tmpPreBuild);
          const preBuildCompletionStatusFile = isCodespace || isRemoteSSH
            ? tmpPath
            : convertToMntPath(tmpPath.replace(/\\/g, "/"));
          const preBuildPath = path.join(activeFileDirPath, execFile);
          if (fs.existsSync(preBuildPath)) {
            terminal?.sendText(
              `sh ${execFile} && touch ${preBuildCompletionStatusFile}`,
            );
            waitForFile(tmpPath, () => {
              console.log(`executing ${execFile}`);
              build(
                filePath,
                astOutputPath,
                extPath,
                activeFileDirPath,
                genSimulationPath,
                genTaskfilePath,
                activeFileName,
                astJsonPath,
              );
            });
            removeFile(tmpPath);
          } else {
            build(
              filePath,
              astOutputPath,
              extPath,
              activeFileDirPath,
              genSimulationPath,
              genTaskfilePath,
              activeFileName,
              astJsonPath,
            );
          }
        } else {
          vscode.window.showErrorMessage(
            `This file contains error(s). Please fix them before proceeding.`,
          );
        }
      } else {
        vscode.window.showWarningMessage(
          `File extension ${activeFileExt} is NOT supported.`,
        );
      }
    }
  });
  context.subscriptions.push(build_cmd);

  const check_cmd = vscode.commands.registerCommand("Check", () => {
    terminal = terminalSetup(terminal);
    if (astYamlPath != "" && simulationYamlPath != "") {
      terminal?.show();
      terminal?.sendText(`cd ${cdDirPath}`);

      const DSE_REPORT_IMAGE = "ghcr.io/boschglobal/dse-report:latest";
      const simVolumePath = isCodespace || isRemoteSSH
        ? `${cdDirPath}/out/sim`
        : `$(pwd)/out/sim`;

      // Pull the latest report image
      terminal?.sendText(`docker pull ${DSE_REPORT_IMAGE}`);

      // Run docker report command
      const reportCmd = `docker run -it --rm -v ${simVolumePath}:/sim ${DSE_REPORT_IMAGE} report /sim`;

      terminal?.sendText(reportCmd);
    } else {
      vscode.window.showWarningMessage(
        `Please run the DSE build command to Generate the files required for the check command.`,
      );
    }
  });
  context.subscriptions.push(check_cmd);

  const run_cmd = vscode.commands.registerCommand("Run", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const [filePath, activeFileExt, activeFileName, activeFileDirPath] =
        getActiveFileInfo(editor);
      if (astYamlPath != "") {
        terminal?.show();
        terminal?.sendText(`cd ${cdDirPath}`);
        //if 'pre_run.sh' is present it gets executed first.
        const execFile = "pre_run.sh";
        const tmpPath: string = path.join(tmpdir(), tmpPreRun);
        const preRunCompletionStatusFile = isCodespace || isRemoteSSH
          ? tmpPath
          : convertToMntPath(tmpPath.replace(/\\/g, "/"));
        const preRunPath = path.join(activeFileDirPath, execFile);
        if (fs.existsSync(preRunPath)) {
          terminal?.sendText(
            `sh ${execFile} && touch ${preRunCompletionStatusFile}`,
          );
          waitForFile(tmpPath, () => {
            console.log(`executing ${execFile}`);
            run(astYamlPath, activeFileDirPath);
          });
          removeFile(tmpPath);
        } else {
          run(astYamlPath, activeFileDirPath);
        }
      } else {
        vscode.window.showWarningMessage(
          `Please run the DSE build command to process dse supported files.`,
        );
      }
    }
  });
  context.subscriptions.push(run_cmd);

  const clean_cmd = vscode.commands.registerCommand("Clean", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    terminal?.show();
    const execFile = "pre_clean.sh";
    const tmpPath: string = path.join(tmpdir(), tmpPreClean);
    const preCleanCompletionStatusFile = isCodespace || isRemoteSSH
      ? tmpPath
      : convertToMntPath(tmpPath.replace(/\\/g, "/"));
    const preCleanPath = path.join(dseDirPath, execFile);
    if (fs.existsSync(preCleanPath)) {
      terminal?.sendText(
        `sh ${execFile} && touch ${preCleanCompletionStatusFile}`,
      );
      waitForFile(tmpPath, () => {
        console.log(`executing ${execFile}`);
        clean(false);
      });
      removeFile(tmpPath);
    } else {
      clean(false);
    }
  });
  context.subscriptions.push(clean_cmd);

  const cleanall_cmd = vscode.commands.registerCommand("Cleanall", () => {
    clearTempFiles();
    terminal = terminalSetup(terminal);
    terminal?.show();
    const execFile = "pre_clean.sh";
    const tmpPath: string = path.join(tmpdir(), tmpPreCleanall);
    const preCleanCompletionStatusFile = isCodespace || isRemoteSSH
      ? tmpPath
      : convertToMntPath(tmpPath.replace(/\\/g, "/"));
    const preCleanPath = path.join(dseDirPath, execFile);
    if (fs.existsSync(preCleanPath)) {
      terminal?.sendText(
        `sh ${execFile} && touch ${preCleanCompletionStatusFile}`,
      );
      waitForFile(tmpPath, () => {
        console.log(`executing ${execFile}`);
        clean(true);
      });
      removeFile(tmpPath);
    } else {
      clean(true);
    }
  });
  context.subscriptions.push(cleanall_cmd);

  const serverModule = context.asAbsolutePath(
    path.join("server", "out", "server.js"),
  );

  // If the extension is launched in debug mode then the debug server options are used
  // Otherwise the run options are used
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
    },
  };

  // Options to control the language client
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "dse" }],
    synchronize: {
      // Notify the server about file changes to '.clientrc files contained in the workspace
      fileEvents: vscode.workspace.createFileSystemWatcher("**/.clientrc"),
    },
  };

  // Create the language client and start the client.
  client = new LanguageClient("dse", "DSE", serverOptions, clientOptions);
  context.subscriptions.push(client.onNotification("dse/modelExports", (data: TaskfileExports) => {
    const document = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === data.uri);
    if (document) {
      taskfileExports.set(document, data);
      validateDocument(document);
    }
  }));
  // Start the client. This will also launch the server
  client.start();
}

vscode.window.onDidCloseTerminal((closedTerminal) => {
  if (closedTerminal === terminal) {
    terminal = undefined;
  }
});

type Taskfile = { name: string; text: string };
type TaskfileExports = { uri: string; models: Record<string, string[]>; tasks: Record<string, string[]>; taskfiles: Record<string, Taskfile> };
const taskfileExports = new WeakMap<vscode.TextDocument, TaskfileExports>();
type UseDeclaration = { name: string; source: string; range: vscode.Range; models?: string[]; tasks?: string[]; taskfile?: Taskfile & { uri: vscode.Uri } };
type UseReference = { name: string; model: boolean; range: vscode.Range };

function usesReference(line: vscode.TextLine): UseReference | undefined {
  const model = /^(\s*model\s+[^\s#]+\s+)(?!external=|arch=|uid=)([^\s#]+)/.exec(line.text);
  const match = model ?? /^(\s*(?:var|file|workflow)\s+[^\s#]+\s+uses\s+)([^\s#]+)/.exec(line.text);
  if (!match) return;
  return {
    name: match[2],
    model: !!model,
    range: new vscode.Range(line.lineNumber, match[1].length, line.lineNumber, match[0].length),
  };
}

function usesDeclarations(document: vscode.TextDocument) {
  const declarations = new Map<string, UseDeclaration>();
  const exportsBySource = taskfileExports.get(document);
  let inUses = false;
  for (let line = 0; line < document.lineCount; line++) {
    const [token] = fsilLexer.tokenize(document.lineAt(line).text).tokens;
    if (!token) continue;
    if (!inUses) {
      if (token.tokenType === Uses) inUses = true;
      else if (![Simulation, Channel, Network].includes(token.tokenType)) break;
      continue;
    }
    if (token.tokenType !== UseItem) break;
    const { use_item, link, version, path } = token.payload;
    const source = token.image.split(/\s+(?:user=|token=|#)/, 1)[0].trim();
    const lua = /\.lua$/i.test(link.value) || /\.lua$/i.test(path.value);
    const key = `${link.value} ${version.value}`;
    const models = lua ? [use_item.value] : exportsBySource?.models[key];
    const tasks = exportsBySource?.tasks[key];
    const taskfile = exportsBySource?.taskfiles[key];
    const start = document.lineAt(line).text.indexOf(use_item.value);
    declarations.set(use_item.value, {
      name: use_item.value,
      source,
      range: new vscode.Range(line, start, line, start + use_item.value.length),
      models,
      tasks,
      taskfile: taskfile && {
        ...taskfile,
        uri: vscode.Uri.from({ scheme: "dse-taskfile", path: `/${link.value.replace(/^\w+:\/\/([^@/]*@)?/, "")}/${version.value}/${taskfile.name}` }),
      },
    });
  }
  return declarations;
}

function resolveUse(declarations: Map<string, UseDeclaration>, ref: UseReference) {
  if (!ref.model) return declarations.get(ref.name);
  for (const entry of declarations.values()) {
    if (entry.models?.includes(ref.name)) return entry;
  }
  // Only fall back to the closest dotted parent when its exports are unknown.
  let name = ref.name;
  while (!declarations.has(name) && name.includes(".")) {
    name = name.slice(0, name.lastIndexOf("."));
  }
  const entry = declarations.get(name);
  return entry?.models ? undefined : entry;
}

function workflowReference(document: vscode.TextDocument, declarations: Map<string, UseDeclaration>, line: number) {
  const workflow = /^(\s*workflow\s+)([^\s#]+)(?:\s+uses\s+([^\s#]+))?\s*(?:#.*)?$/.exec(document.lineAt(line).text);
  if (!workflow) return;
  const [, prefix, name, uses] = workflow;
  // Without an explicit `uses`, a workflow is provided by the enclosing model.
  let owner = line;
  while (!uses && owner > 0) {
    if (/^\s*(?:model|stack|simulation)\b/.test(document.lineAt(--owner).text)) break;
  }
  const ref = usesReference(document.lineAt(owner));
  return {
    name,
    range: new vscode.Range(line, prefix.length, line, prefix.length + name.length),
    provider: ref && (uses || ref.model) ? resolveUse(declarations, ref) : undefined,
  };
}

function taskPosition(text: string, task: string) {
  const lines = text.split(/\r?\n/);
  const tasks = lines.findIndex(line => /^tasks\s*:/.test(line));
  const indent = lines.slice(tasks + 1).find(line => /^ +[^\s#]/.test(line))?.search(/\S/);
  const key = new RegExp(`^ {${indent}}(["']?)${task.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1\\s*:(?:\\s|$)`);
  const line = lines.findIndex((text, index) => index > tasks && key.test(text));
  if (tasks >= 0 && line >= 0) return new vscode.Position(line, indent!);
}

// Lines nested below the YAML entry on `parent`, ignoring blank and comment lines.
function nestedLines(lines: string[], parent: number) {
  const indent = lines[parent].search(/\S/);
  const nested: number[] = [];
  for (let line = parent + 1; line < lines.length; line++) {
    if (!/^\s*[^\s#]/.test(lines[line])) continue;
    if (lines[line].search(/\S/) <= indent) break;
    nested.push(line);
  }
  return nested;
}

function childEntry(lines: string[], parent: number, key: string) {
  const nested = nestedLines(lines, parent);
  const indent = nested.length ? lines[nested[0]].search(/\S/) : 0;
  return nested.find(line => lines[line].search(/\S/) === indent && /^\s*(["']?)(.*?)\1\s*:(?:\s|$)/.exec(lines[line])?.[2] === key);
}

// Locates a task var in a Taskfile: its `metadata.vars` entry (returned as YAML), else its own `vars` entry, else the task (not `declared`).
function taskVar(text: string, task: string, name: string) {
  const start = taskPosition(text, task);
  if (!start) return;
  const lines = text.split(/\r?\n/);
  const find = (...keys: string[]) =>
    keys.reduce<number | undefined>((line, key) => line === undefined ? undefined : childEntry(lines, line, key), start.line);
  const metadata = find("metadata", "vars", name);
  const line = metadata ?? find("vars", name) ?? start.line;
  const position = new vscode.Position(line, lines[line].search(/\S/));
  const declared = line !== start.line;
  if (metadata === undefined) return { position, declared };
  const nested = nestedLines(lines, metadata);
  // Drop the entry's own indentation, keeping the inner one.
  const entry = lines
    .slice(metadata, (nested.length ? nested[nested.length - 1] : metadata) + 1)
    .map(row => row.replace(/^ +/, spaces => spaces.slice(position.character)));
  return { position, declared, metadata: entry.join("\n") };
}

function workflowVar(document: vscode.TextDocument, declarations: Map<string, UseDeclaration>, line: number) {
  const match = /^(\s*var\s+)([^\s#]+)/.exec(document.lineAt(line).text);
  if (!match) return;
  // The vars of a workflow directly follow its `workflow` line.
  let owner = line - 1;
  while (owner >= 0 && /^\s*(?:var\s|#|$)/.test(document.lineAt(owner).text)) owner--;
  const workflow = owner >= 0 ? workflowReference(document, declarations, owner) : undefined;
  const provider = workflow?.provider;
  if (!workflow || !provider?.taskfile) return;
  const variable = taskVar(provider.taskfile.text, workflow.name, match[2]);
  const range = new vscode.Range(line, match[1].length, line, match[1].length + match[2].length);
  return variable && { ...variable, name: match[2], range, workflow: workflow.name, provider: provider.name, taskfile: provider.taskfile };
}

function referenceDiagnostics(document: vscode.TextDocument): vscode.Diagnostic[] {
  const declarations = usesDeclarations(document);
  const diagnostics: vscode.Diagnostic[] = [];

  function report(range: vscode.Range, message: string) {
    const diagnostic = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Error);
    diagnostic.code = "unresolved-reference";
    diagnostics.push(diagnostic);
  }

  for (let line = 0; line < document.lineCount; line++) {
    const variable = workflowVar(document, declarations, line);
    if (variable && !variable.declared) {
      report(variable.range, `Var '${variable.name}' was not found in the metadata.vars or vars of workflow '${variable.workflow}' in the Taskfile for '${variable.provider}'.`);
    }

    const ref = usesReference(document.lineAt(line));
    if (ref && !resolveUse(declarations, ref)) {
      report(ref.range, ref.model
        ? `Model '${ref.name}' is not provided by any entry in the uses section.`
        : `'${ref.name}' is not declared in the uses section.`);
      continue;
    }

    const workflow = workflowReference(document, declarations, line);
    const provider = workflow?.provider;
    if (workflow && provider?.tasks && !provider.tasks.includes(workflow.name)) {
      report(workflow.range, `Workflow '${workflow.name}' was not found in the Taskfile for '${provider.name}'.`);
    }
  }
  return diagnostics;
}

function waitForFile(path: string, callback: () => void, interval = 1000) {
  let hasRun = false;
  const checkInterval = setInterval(() => {
    if (fs.existsSync(path) && !hasRun) {
      hasRun = true;
      clearInterval(checkInterval);
      callback();
    }
  }, interval);
}

function validateDiagnostics(
  activeEditor: typeof vscode.window.activeTextEditor,
  diagnosticCollection: vscode.DiagnosticCollection,
): boolean {
  if (!activeEditor) {
    return false;
  }
  const documentUri = activeEditor?.document.uri;
  const existingDiagnostics = diagnosticCollection.get(documentUri);
  if (existingDiagnostics && existingDiagnostics.length > 0) {
    return false;
  }
  return true;
}

function build(
  filePath: string,
  astOutputPath: string,
  extPath: string,
  activeFileDirPath: string,
  genSimulationPath: string,
  genTaskfilePath: string,
  activeFileName: string,
  astJsonPath: string,
) {
  const DSE_BUILDER_IMAGE = "ghcr.io/boschglobal/dse-builder:latest";
  const dockerConfigDir = isCodespace
                        ? "/var/lib/docker/codespacemount/.persistedshare/.docker"
                        : `\${DOCKER_CONFIG:-$HOME/.docker}`;
  const dseScriptName = path.basename(filePath);
  const workdir = activeFileDirPath;

  const tmpPathBuild = path.join(tmpdir(), "build_completed");
  const buildCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPathBuild
    : convertToMntPath(tmpPathBuild.replace(/\\/g, "/"));

  const loginCmd = `echo "$AR_TOKEN" | docker login -u "$AR_USER" --password-stdin "$DSE_DOCKER_REPO"`;

  // Get git repo root and project directory (similar to Makefile)
  let repoRoot = workdir;
  let projDir = workdir;
  if (!isCodespace || !isRemoteSSH) {
    // Get git repo root: git rev-parse --show-toplevel
    exec("git rev-parse --show-toplevel", { cwd: workdir }, async (err, stdout) => {
      if (!err && stdout) {
        repoRoot = stdout.trim();
      }

      // Get git prefix: git rev-parse --show-prefix
      exec("git rev-parse --show-prefix", { cwd: workdir }, async (prefixErr, prefixStdout) => {
        if (!prefixErr && prefixStdout) {
          const prefix = prefixStdout.trim();
          projDir = `/repo/${prefix}`;
        } else {
          projDir = `/repo`;
        }

        // Build docker command with paths similar to Makefile
        const workdirMnt = convertToMntPath(workdir.replace(/\\/g, "/"));
        const repoRootMnt = convertToMntPath(repoRoot.replace(/\\/g, "/"));
        const envFilePath = await promptForEnvFilePrefix();
        terminal?.show();
        const envFileArg = envFilePath ? `--env-file ${convertToMntPath(envFilePath.replace(/\\/g, "/"))} \\\n          ` : "";

        const dockerCmd = `docker run -it --rm \\
          --user $(id -u):$(id -g) \\
          --group-add $(stat -c '%g' /var/run/docker.sock) \\
          -v ${dockerConfigDir}:/docker-config:ro \\
          -v ${workdirMnt}:/workdir \\
          -v ${repoRootMnt}:/repo \\
          -w ${projDir} \\
          ${envFileArg}-e DOCKER_CONFIG=/docker-config \\
          -e HOME=/workdir \\
          -e PROJDIR=${projDir} \\
          -e WORKDIR=${projDir} \\
          -e ENTRYWORKDIR=${workdirMnt} \\
          -e AR_USER -e AR_TOKEN -e GHE_USER -e GHE_TOKEN -e GHE_PAT \\
          -e DSE_DOCKER_REPO \\
          -v /var/run/docker.sock:/var/run/docker.sock \\
          ${DSE_BUILDER_IMAGE} ${dseScriptName} && touch ${buildCompletionStatusFile}`;

        const cmd = dockerLoginNeeded()
          ? `${loginCmd} && ${dockerCmd}`
          : dockerCmd;
        terminal?.sendText(cmd);
      });
    });
  } else {
    // For Codespace, also calculate git paths for nested Docker containers
    exec("git rev-parse --show-toplevel", { cwd: workdir }, async (err, stdout) => {
      if (!err && stdout) {
        repoRoot = stdout.trim();
      }

      exec("git rev-parse --show-prefix", { cwd: workdir }, async (prefixErr, prefixStdout) => {
        if (!prefixErr && prefixStdout) {
          const prefix = prefixStdout.trim();
          projDir = `/repo/${prefix}`;
        } else {
          projDir = `/repo`;
        }
        // In GitHub Codespaces using docker-outside-of-docker (DooD), the Docker daemon
        // does not resolve the workspace through the dev container's `/workspaces` mount.
        // Instead, it sees the repository under
        // `/var/lib/docker/codespacemount/workspace`. Without this remapping, bind
        // mounts expose an incomplete/stale workspace (e.g. only the `out/` directory),
        // causing the builder to fail to locate files such as `openloop.dse`.
        // Host paths seen by the Docker daemon
        const dockerWorkdir = workdir.replace(
          "/workspaces",
          daemonWorkspace
        );

        const dockerRepoRoot = repoRoot.replace(
          "/workspaces",
          daemonWorkspace
        );
        // In GitHub Codespaces, the Docker socket's group ID as seen inside the
        // builder container can differ from the host's group ID (e.g. host=0,
        // container=800). Determine the GID from the container's perspective so
        // `--group-add` grants the builder access to the mounted Docker socket for
        // nested Docker commands.
        // Determine the socket GID as seen INSIDE the builder container
        const socketGidCmd = `docker run --rm \
          -v /var/run/docker.sock:/var/run/docker.sock \
          --entrypoint sh \
          ${DSE_BUILDER_IMAGE} \
          -c 'stat -c "%g" /var/run/docker.sock'`;

        exec(socketGidCmd, async (gidErr, gidStdout) => {
          const socketGid =
            !gidErr && gidStdout ? gidStdout.trim() : "0";

          console.log("Docker socket GID:", socketGid);
          const envFilePath = await promptForEnvFilePrefix();
          terminal?.show();
          const envFileArg = envFilePath ? `--env-file ${convertToMntPath(envFilePath.replace(/\\/g, "/"))} \\\n            ` : "";

          const dockerCmd = `docker run -it --rm \\
            --user $(id -u):$(id -g) \\
            --group-add ${socketGid} \\
            -v ${dockerConfigDir}:/docker-config:ro \\
            -v ${dockerWorkdir}:/workdir \\
            -v ${daemonWorkspace}:/workspaces \\
            -v ${dockerRepoRoot}:/repo \\
            -w ${projDir} \\
            ${envFileArg}-e DOCKER_CONFIG=/docker-config \\
            -e HOME=/workdir \\
            -e PROJDIR=${projDir} \\
            -e WORKDIR=${projDir} \\
            -e ENTRYWORKDIR=${dockerWorkdir} \\
            -e AR_USER -e AR_TOKEN -e GHE_USER -e GHE_TOKEN -e GHE_PAT \\
            -e DSE_DOCKER_REPO \\
            -v /var/run/docker.sock:/var/run/docker.sock \\
            ${DSE_BUILDER_IMAGE} ${dseScriptName} && touch ${buildCompletionStatusFile}`;

          const cmd = dockerLoginNeeded()
            ? `${loginCmd} && ${dockerCmd}`
            : dockerCmd;
          terminal?.sendText(cmd);
        });
      });
    });
  }

  simulationYamlPath = path.join(activeFileDirPath, "out/simulation.yaml");

  const startTime = Date.now();
  const interval = setInterval(() => {
    if (fs.existsSync(genSimulationPath) && fs.existsSync(genTaskfilePath) && fs.existsSync(tmpPathBuild)) {
      clearInterval(interval);
      // openFile(genSimulationPath); // makes activeFileDirPath to the out folder path
      // removeFile(path.join(activeFileDirPath, 'out', activeFileName + ".json"));      

      tmpterminal?.sendText(`rm -f /tmp/dse_*`);
      setVars(astJsonPath, terminal);

      //if 'post_build.sh' is present in active dsl dir path it gets executed.
      const execFile = "post_build.sh";
      const postBuildPath = path.join(activeFileDirPath, execFile);
      if (fs.existsSync(postBuildPath)) {
        waitForFile(tmpPathBuild, () => {
          console.log(`executing ${execFile}`);
          terminal?.sendText(`sh ${execFile}`);
          removeFile(tmpPathBuild);
        });
      }
    } else if (Date.now() - startTime > timeout) {
      clearInterval(interval);
    }
  }, checkInterval);
}

function run(astYamlPath: string, activeFileDirPath: string) {
  const DSE_SIMER_IMAGE = "ghcr.io/boschglobal/dse-simer:latest";
  const simPath = isCodespace || isRemoteSSH
    ? path.join(activeFileDirPath.replace("/workspaces", daemonWorkspace), "out/sim")
    : convertToMntPath(path.join(activeFileDirPath, "out/sim").replace(/\\/g, "/"));

  const tmpPath = path.join(tmpdir(), tmpSimRun);
  const simCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPath
    : convertToMntPath(tmpPath.replace(/\\/g, "/"));
  // Docker command for running simulation
  const dockerCmd = `docker run -it --rm -v ${simPath}:/sim ${DSE_SIMER_IMAGE} && touch ${simCompletionStatusFile}`;
  terminal?.sendText(`docker pull ${DSE_SIMER_IMAGE}`);
  terminal?.sendText(dockerCmd);

  const execFile = "post_run.sh";
  const postRunPath = path.join(activeFileDirPath, execFile);
  if (fs.existsSync(postRunPath)) {
    waitForFile(tmpPath, () => {
      console.log(`executing ${execFile}`);
      terminal?.sendText(`sh ${execFile}`);
    });
    removeFile(tmpPath);
  }
}

function clean(all: boolean = false) {
  const tmpPathClean = path.join(tmpdir(), "clean_completed");
  const cleanCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPathClean
    : convertToMntPath(tmpPathClean.replace(/\\/g, "/"));

  const tmpPathCleanall = path.join(tmpdir(), "cleanall_completed");
  const cleanallCompletionStatusFile = isCodespace || isRemoteSSH
    ? tmpPathCleanall
    : convertToMntPath(tmpPathCleanall.replace(/\\/g, "/"));

  const execFile = "post_clean.sh";
  const postCleanPath = path.join(dseDirPath, execFile);

  if (all === false) {
    const cleanCmd = isCodespace || isRemoteSSH
      ? `sudo sh -c 'if [ -d out/ ]; then find out -mindepth 1 -maxdepth 1 ! -name downloads -exec rm -rf {} +; fi' && touch ${cleanCompletionStatusFile}`
      : `if [ -d out/ ]; then find out -mindepth 1 -maxdepth 1 ! -name downloads -exec rm -rf {} +; fi && touch ${cleanCompletionStatusFile}`;
    terminal?.sendText(cleanCmd);
    if (fs.existsSync(postCleanPath)) {
      waitForFile(tmpPathClean, () => {
        console.log(`executing ${execFile}`);
        terminal?.sendText(`sh ${execFile}`);
        removeFile(tmpPathClean);
      });
    }
  } else {
    const cleanallCmd = isCodespace || isRemoteSSH
      ? `sudo rm -rf out && touch ${cleanallCompletionStatusFile}`
      : `rm -rf out && touch ${cleanallCompletionStatusFile}`;
    terminal?.sendText(cleanallCmd);
    if (fs.existsSync(postCleanPath)) {
      waitForFile(tmpPathCleanall, () => {
        console.log(`executing ${execFile}`);
        terminal?.sendText(`sh ${execFile}`);
        removeFile(tmpPathCleanall);
      });
    }
  }
}

function setVars(astJsonPath: string, terminal: vscode.Terminal | undefined) {
  try {
    const rawData = fs.readFileSync(astJsonPath, "utf-8");
    const jsonData = JSON.parse(rawData);

    // setting env vars
    jsonData.children.stacks.forEach((stack: { env_vars: any[] }) => {
      stack.env_vars?.forEach((envVar) => {
        const name = envVar.object.payload.env_var_name.value;
        const value = envVar.object.payload.env_var_value.value;
        envVars[name] = value;
        terminal?.sendText(`export ${name}=${value}`);
      });
    });
  } catch (err) {
    console.error(err);
  }
}

function getActiveFileInfo(
  editor: vscode.TextEditor,
): [string, string, string, string] {
  const filePath = editor.document.uri.fsPath;
  const activeFileExt = path.extname(filePath);
  const activeFileName = path.basename(filePath, path.extname(filePath));
  const activeFileDirPath = path.dirname(filePath);
  dseDirPath = activeFileDirPath;
  return [filePath, activeFileExt, activeFileName, activeFileDirPath];
}

function removeFile(filePath: string) {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function clearTempFiles() {
  const fileNames: string[] = [
    tmpPreBuild,
    tmpPreRun,
    tmpPreClean,
    tmpPreCleanall,
    tmpSimRun,
    tmpBuild,
  ];
  fileNames.forEach((file) => {
    const fullPath = path.join(tmpdir(), file);
    try {
      removeFile(fullPath);
    } catch (err) {
      console.error(err);
    }
  });
}

function terminalSetup(
  terminal: vscode.Terminal | undefined,
): vscode.Terminal | undefined {
  if (!terminal || terminal.exitStatus !== undefined) {
    if (isCodespace || isRemoteSSH) {
      terminal = vscode.window.createTerminal({
        name: "Codespace Terminal",
        shellPath: "/bin/bash",
      });
      console.log("Running inside GitHub Codespaces");
    } else {
      terminal = vscode.window.createTerminal({
        name: "WSL Terminal",
        shellPath: "wsl.exe",
      });
      console.log("Running on local VS Code");
    }
  }
  return terminal;
}

// converting path to the mount path in WSL
function convertToMntPath(winPath: string): string {
  return winPath
    .replace(/\\/g, "/")
    .replace(/^([A-Za-z]):/, (_, drive) => `/mnt/${drive.toLowerCase()}`);
}

function convertToWinPath(mntPath: string): string {
  return mntPath
    .replace(/^\/mnt\/([a-z])\//, (_, drive) => `${drive.toUpperCase()}:\\`)
    .replace(/\//g, "\\");
}

async function promptForEnvFilePrefix(): Promise<string> {
  const loadChoice = await vscode.window.showQuickPick(
    [
      { label: "Yes", description: "Load variables from an env file" },
      { label: "No", description: "Continue without loading an env file" },
    ],
    {
      title: "Build: Load Env File",
      placeHolder: "Select whether to load an env file before running docker build",
      ignoreFocusOut: true,
    },
  );

  if (!loadChoice || loadChoice.label !== "Yes") {
    return "";
  }

  const envCandidateGroups = await Promise.all([
    vscode.workspace.findFiles("**/.env*", "**/node_modules/**", 200),
  ]);
  const envCandidatesMap = new Map<string, vscode.Uri>();
  envCandidateGroups.flat().forEach((uri) => {
    envCandidatesMap.set(uri.fsPath, uri);
  });
  const envCandidates = Array.from(envCandidatesMap.values());

  const envFilePickItems: vscode.QuickPickItem[] = envCandidates.map((uri) => ({
    label: path.basename(uri.fsPath),
    description: uri.fsPath,
  }));

  envFilePickItems.unshift({
    label: "$(folder-opened) Browse...",
    description: "Pick any file from disk",
  });

  const pickedEnvFile = await vscode.window.showQuickPick(envFilePickItems, {
    title: "Build: Select Env File",
    placeHolder: "Choose an env file to pass into the docker build command",
    ignoreFocusOut: true,
  });

  if (!pickedEnvFile) {
    return "";
  }

  let envFilePath = "";
  if (pickedEnvFile.label === "$(folder-opened) Browse...") {
    const selection = await vscode.window.showOpenDialog({
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      openLabel: "Load Env File",
      filters: {
        "Env Files": ["env*"],
      },
    });

    if (!selection || selection.length === 0) {
      return "";
    }

    envFilePath = selection[0].fsPath;
  } else {
    envFilePath = pickedEnvFile.description ?? "";
  }

  if (!envFilePath) {
    return "";
  }

  const confirmChoice = await vscode.window.showQuickPick(
    [
      { label: "Load", description: path.basename(envFilePath) },
      { label: "Cancel", description: "Do not load env file" },
    ],
    {
      title: "Build: Confirm Env File",
      placeHolder: "Confirm env file selection",
      ignoreFocusOut: true,
    },
  );

  if (!confirmChoice || confirmChoice.label !== "Load") {
    return "";
  }

  vscode.window.showInformationMessage(
    `Using env file: ${path.basename(envFilePath)}`,
  );

  return envFilePath;
}

async function openFile(filePath: string) {
  try {
    const uri = vscode.Uri.file(filePath);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
  } catch (error) {
    console.log(`Error opening file: ${error}`);
  }
}

function buildPreviewMessage(text: string) {
  try {
    const ast = parse(text);
    if (Array.isArray(ast)) {
      const first = ast[0];
      const line = first?.range ? `Line ${first.range.start.line + 1}: ` : "";
      return { type: "error", message: `${line}${first?.message ?? "Syntax error"}` };
    }
    const graph = jsonFormatterD3(ast);
    graph.nodes.sort((a, b) => a.id - b.id);
    return { type: "graph", graph };
  } catch (error) {
    return { type: "error", message: `Unable to build preview: ${error}` };
  }
}

function getPreviewContent(webview: vscode.Webview, astDagUri: vscode.Uri): string {
  const scriptUri = (...segments: string[]) =>
    webview.asWebviewUri(vscode.Uri.joinPath(astDagUri, ...segments));
  const nonce = randomBytes(16).toString("base64");
  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
    <title>Live Preview</title>
    <style>
        body {
            background-color: white;
            margin: 0;
        }
        #error {
            display: none;
            padding: 8px 12px;
            background-color: #fdecea;
            color: #b00020;
            font: 13px sans-serif;
            white-space: pre-wrap;
        }
        .node text {
            font: 13px sans-serif;
            pointer-events: none;
            fill: #222;
        }
        .node text .strong {
            font-weight: 600;
        }
        .node text .sub {
            font-size: 11px;
            fill: #444;
        }
        .node text .meta {
            font-size: 10.5px;
            fill: #555;
        }
        .node {
            cursor: grab;
        }
        .edge-label {
            font: 11px sans-serif;
            fill: #3b4a5a;
            paint-order: stroke;
            stroke: #fff;
            stroke-width: 4px;
            stroke-linejoin: round;
            pointer-events: none;
        }
        .divider-label {
            font: 12px sans-serif;
            fill: #6b7785;
        }
        svg {
            display: block;
            margin: 0 auto;
            padding: 10px;
            overflow: visible;
        }
        #details {
            position: sticky;
            bottom: 0;
            padding: 8px 14px;
            background-color: #f5f7fa;
            border-top: 1px solid #c5cdd8;
            color: #222;
            font: 12.5px sans-serif;
            min-height: 20px;
        }
        #details .title {
            font-weight: 600;
            margin-bottom: 2px;
        }
        #details .hint {
            color: #6b7785;
        }
        #details .row {
            color: #333;
        }
    </style>
</head>
<body>
    <div id="error"></div>
    <div class="tree-container">
        <svg></svg>
    </div>
    <div id="details"></div>
    <script nonce="${nonce}" src="${scriptUri("node_modules", "d3", "dist", "d3.min.js")}"></script>
    <script nonce="${nonce}" src="${scriptUri("ast.js")}"></script>
</body>
</html>`;
}

function jsonFormatterD3(json_data: any): typeof default_struct {
  outJson = { ...default_struct };
  try {
    if (json_data !== undefined) {
      outJson.nodes = [];
      outJson.links = [];
      outJson.stacks = [];

      let model_count = 0;
      for (const stack of json_data.children.stacks) {
        model_count += stack.children.models.length;
      }

      let id = 1;
      for (const stack of json_data.children.stacks) {
        const stack_payload = stack.object?.payload;
        const stack_info: Stack = {
          name: payloadValue(stack_payload?.stack_name) ?? "",
          stacked: stack_payload?.stacked?.value === "true",
          sequential: stack_payload?.sequential?.value === "true",
          arch: payloadValue(stack_payload?.stack_arch),
          models: [],
        };
        outJson.stacks.push(stack_info);
        for (const model of stack.children.models) {
          const model_payload = model.object.payload;
          const details: string[] = [];
          for (const key of ["channels", "env_vars", "files", "vars", "annotations", "workflow"]) {
            const children = model.children[key];
            for (const child of Array.isArray(children) ? children : children ? [children] : []) {
              if (child.object?.image) {
                details.push(child.object.image);
              }
            }
          }
          const node_data: Node = {
            id,
            name: model_payload.model_name.value,
            type: "rect",
            model: payloadValue(model_payload.model_repo_name),
            arch: payloadValue(model_payload.model_arch),
            uid: payloadValue(model_payload.model_uid),
            external: model_payload.external?.value === "true",
            details,
          };
          outJson.nodes.push(node_data);
          stack_info.models.push(id);
          for (const channel of model.children.channels) {
            const node_data: Node = {} as Node;
            if (
              !outJson.nodes.find(
                (node) =>
                  node.name === channel.object.payload.channel_name.value,
              )
            ) {
              model_count += 1;
              node_data.id = model_count;
              node_data.name = channel.object.payload.channel_name.value;
              node_data.alias = channel.object.payload.channel_alias.value;
              node_data.type = "vertical_rounded_rect";
              outJson.nodes.push(node_data);
            }
          }
          id += 1;
        }
      }

      for (const channel of json_data.children.channels) {
        const channel_name = channel.object.payload.channel_name.value;
        for (const network of channel.children.networks) {
          const node_data: Node = {} as Node;
          if (
            !outJson.nodes.find(
              (node) => node.name === network.object.payload.network_name.value,
            )
          ) {
            model_count += 1;
            node_data.id = model_count;
            node_data.channel_name = channel_name;
            node_data.name = network.object.payload.network_name.value;
            node_data.mime_type = network.object.payload.mime_type.value;
            node_data.type = "horizontal_rect";
            outJson.nodes.push(node_data);
          }
        }
      }

      for (const stack of json_data.children.stacks) {
        for (const model of stack.children.models) {
          const node_id = outJson.nodes.find(
            (node) => node.name === model.object.payload.model_name.value,
          )!.id;

          for (const channel of model.children.channels) {
            const channel_data = outJson.nodes.find(
              (node) => node.name === channel.object.payload.channel_name.value,
            );
            if (channel_data) {
              const link_data: Link = {
                source: node_id,
                target: channel_data.id,
                type: "link_to_channel",
                alias: payloadValue(channel.object.payload.channel_alias),
              };
              outJson.links.push(link_data);
            }

            const channel_name = channel.object.payload.channel_name.value;
            const foundNode = outJson.nodes.find(
              (node) => node.channel_name === channel_name,
            );
            if (foundNode) {
              const can_id = foundNode.id;
              const tmp_link = {
                source: node_id,
                target: can_id,
                type: "link_to_can",
              };
              const exists = outJson.links.some(
                (link) =>
                  link.source === tmp_link.source &&
                  link.target === tmp_link.target,
              );
              exists ? "" : outJson.links.push(tmp_link);
            }
          }
        }
      }

      const targetCount: Record<number, number> = {};
      outJson.links.forEach((link) => {
        targetCount[link.target] = (targetCount[link.target] || 0) + 1;
      });

      for (const tgt in targetCount) {
        outJson.nodes.forEach((node) => {
          if (node.id.toString() === tgt && targetCount[tgt] >= 5) {
            node["type"] = "horizontal_rounded_rect";
          }
        });
      }
    }
  } catch (error) {
    outJson = { ...default_struct };
    console.log(error);
  }
  return outJson;
}

function dockerLoginNeeded(): boolean {
  try {
    const dockerConfig = path.join(
      process.env.DOCKER_CONFIG ??
      path.join(process.env.HOME ?? "", ".docker"),
      "config.json",
    );

    const config = JSON.parse(fs.readFileSync(dockerConfig, "utf8"));

    return !config?.auths?.["artifactory.boschdevcloud.com"]?.auth;
  } catch {
    return true;
  }
}

export async function deactivate() {
  if (client) {
    try {
      await client.stop();
    } catch (err) {
      console.log(`[WARN] Error stopping language client: ${err}`);
    }
  }

  console.log(`[INFO] Extension deactivated successfully`);
}
