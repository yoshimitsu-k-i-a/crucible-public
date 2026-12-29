export interface Disposable { dispose(): unknown; }
export interface Uri { readonly fsPath: string; toString?(skipEncoding?: boolean): string; }
export interface ExtensionContext {
  readonly workspaceState?: { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
  readonly subscriptions: Disposable[];
  readonly secrets?: {
    get(key: string): PromiseLike<string | undefined>;
    store(key: string, value: string): PromiseLike<void>;
    delete(key: string): PromiseLike<void>;
  };
}
export interface StatusBarItem extends Disposable {
  text: string;
  tooltip?: string | undefined;
  command?: string | undefined;
  show(): void;
}
export interface FileSystemWatcher extends Disposable {
  onDidCreate(listener: (uri: Uri) => unknown): Disposable;
  onDidChange(listener: (uri: Uri) => unknown): Disposable;
  onDidDelete(listener: (uri: Uri) => unknown): Disposable;
}
export interface Terminal {
  readonly name: string;
  readonly exitStatus?: { readonly code: number | undefined } | undefined;
  show(preserveFocus?: boolean): void;
  sendText(text: string, shouldExecute?: boolean): void;
}
export interface QuickPickItem { readonly label: string; readonly description?: string | undefined; readonly detail?: string | undefined; }
export interface CancellationToken { readonly isCancellationRequested: boolean; }
export type ViewColumn = number;
export interface Webview {
  readonly cspSource?: string | undefined;
  options: { enableScripts?: boolean | undefined; localResourceRoots?: readonly Uri[] | undefined };
  html: string;
  asWebviewUri?(localResource: Uri): Uri;
  postMessage(message: unknown): PromiseLike<boolean>;
  onDidReceiveMessage(listener: (message: unknown) => unknown): Disposable;
}
export interface WebviewView {
  readonly webview: Webview;
  readonly visible?: boolean | undefined;
  onDidDispose(listener: () => unknown): Disposable;
  onDidChangeVisibility?(listener: () => unknown): Disposable;
  show?(preserveFocus?: boolean): void;
}
export interface WebviewPanel extends Disposable, Pick<WebviewView, 'webview' | 'visible' | 'onDidDispose'> {
  readonly viewType?: string | undefined;
  title: string;
  readonly active?: boolean | undefined;
  readonly viewColumn?: ViewColumn | undefined;
  reveal(viewColumn?: ViewColumn, preserveFocus?: boolean): void;
  onDidChangeViewState?(listener: (event: { readonly webviewPanel: WebviewPanel }) => unknown): Disposable;
}
export interface WebviewViewProvider { resolveWebviewView(webviewView: WebviewView, context: unknown, token: CancellationToken): void | PromiseLike<void>; }
export interface VscodeApi {
  readonly StatusBarAlignment: { readonly Left: number; readonly Right: number };
  readonly ColorThemeKind?: { readonly Light: number; readonly Dark: number; readonly HighContrast: number; readonly HighContrastLight?: number } | undefined;
  readonly ViewColumn?: { readonly Active: ViewColumn; readonly Beside: ViewColumn; readonly One: ViewColumn; readonly Two: ViewColumn } | undefined;
  readonly Uri: { file(fsPath: string): Uri; parse?(value: string): Uri };
  readonly Range?: (new (startLine: number, startCharacter: number, endLine: number, endCharacter: number) => unknown) | undefined;
  readonly env?: { readonly appName?: string | undefined; openExternal(target: Uri): PromiseLike<boolean> } | undefined;
  readonly window: {
    showSaveDialog?(options?: { filters?: Record<string, string[]>; saveLabel?: string }): PromiseLike<Uri | undefined>;
    readonly terminals: readonly Terminal[];
    readonly state?: { readonly focused: boolean } | undefined;
    readonly onDidChangeWindowState?: ((listener: (state: { readonly focused: boolean }) => unknown) => Disposable) | undefined;
    readonly activeColorTheme?: { readonly kind: number } | undefined;
    readonly onDidChangeActiveColorTheme?: ((listener: (theme: { readonly kind: number }) => unknown) => Disposable) | undefined;
    registerWebviewViewProvider?(viewId: string, provider: WebviewViewProvider, options?: { readonly webviewOptions?: { readonly retainContextWhenHidden?: boolean | undefined } | undefined }): Disposable;
    createWebviewPanel?(
      viewType: string,
      title: string,
      showOptions: ViewColumn | { readonly viewColumn: ViewColumn; readonly preserveFocus?: boolean | undefined },
      options?: { readonly enableScripts?: boolean | undefined; readonly retainContextWhenHidden?: boolean | undefined; readonly enableFindWidget?: boolean | undefined; readonly localResourceRoots?: readonly Uri[] | undefined },
    ): WebviewPanel;
    createStatusBarItem(alignment?: number, priority?: number): StatusBarItem;
    createTerminal(options: { readonly name: string; readonly cwd?: string | undefined }): Terminal;
    showQuickPick<T extends QuickPickItem>(items: readonly T[], options?: { readonly ignoreFocusOut?: boolean; readonly placeHolder?: string | undefined; readonly title?: string | undefined }): PromiseLike<T | undefined>;
    showInputBox(options?: { readonly ignoreFocusOut?: boolean; readonly password?: boolean;  readonly prompt?: string | undefined; readonly placeHolder?: string | undefined; readonly value?: string | undefined; readonly validateInput?: ((value: string) => string | undefined | null) | undefined }): PromiseLike<string | undefined>;
    showOpenDialog?(options?: { readonly canSelectMany?: boolean; readonly canSelectFiles?: boolean; readonly canSelectFolders?: boolean; readonly defaultUri?: Uri; readonly openLabel?: string }): PromiseLike<readonly Uri[] | undefined>;
    showInformationMessage(message: string, ...items: string[]): PromiseLike<string | undefined>;
    showWarningMessage(message: string, ...items: (string | { modal: boolean; detail: string })[]): PromiseLike<string | undefined>;
    showErrorMessage(message: string, ...items: string[]): PromiseLike<string | undefined>;
    showTextDocument(uri: Uri, options?: { readonly selection?: unknown; readonly preview?: boolean | undefined }): PromiseLike<unknown>;
  };
  readonly workspace: {
    readonly isTrusted?: boolean;
    readonly workspaceFolders?: readonly { readonly uri: Uri; readonly name: string }[] | undefined;
    getConfiguration(section?: string): { get<T>(key: string, defaultValue?: T): T | undefined };
    createFileSystemWatcher(globPattern: string): FileSystemWatcher;
  };
  readonly commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
    executeCommand<T = unknown>(command: string, ...rest: unknown[]): PromiseLike<T>;
    getCommands?(filterInternal?: boolean): PromiseLike<string[]>;
  };
}
