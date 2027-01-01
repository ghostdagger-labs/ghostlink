/** The platform-specific filename expected at the root of resourcesPath. */
export declare const helperName: string;

/** Narrow structural types let an Electron app use its own version of Electron. */
interface Frame {
  readonly url: string;
  readonly origin: string;
  send(channel: string, value: unknown): void;
}
type WindowEvent = 'destroyed' | 'render-process-gone' | 'did-navigate';
interface Contents {
  readonly mainFrame: Frame;
  getURL(): string;
  isDestroyed(): boolean;
  once(event: WindowEvent, listener: () => void): unknown;
  removeListener(event: WindowEvent, listener: () => void): unknown;
}
interface InvokeEvent {
  readonly sender: Contents;
  readonly senderFrame: Frame | null;
}
export interface ElectronHostOptions {
  readonly ipcMain: {
    handle(channel: string, listener: (event: InvokeEvent, ...args: unknown[]) => Promise<unknown>): void;
    removeHandler(channel: string): void;
  };
  /** Only the main frame of this WebContents can invoke commands. */
  readonly webContents: Contents;
  /** Exact document served by the app's secure, standard custom scheme. */
  readonly documentUrl: string;
  /** Absolute trusted installation directory. Packaged apps use process.resourcesPath. */
  readonly resourcesPath: string;
  /** Lowercase SHA-256 of the final helper, pinned in the app at build time. */
  readonly helperSha256: string;
  /** Optional merchant credential provided privately by the main process. */
  readonly guestToken?: string;
  /** Enable the optional native account check. Requires matching preload and Rust configuration. */
  readonly enableAccountCheck?: boolean;
}

/**
 * Bind one trusted window before loading its page. Returns an idempotent cleanup
 * that closes the helper and removes IPC handlers. Also runs on destruction or crash.
 */
export declare function bindElectronHost(options: ElectronHostOptions): () => void;
