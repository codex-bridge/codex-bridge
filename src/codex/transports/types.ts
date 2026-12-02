export type CodexTransportMode = "stdio" | "websocket" | "shared-daemon";

export type TransportListener = {
  onMessage: (message: string) => void;
  onDisconnected: (error: Error) => void;
};

/** A message transport owns its connection, never the shared daemon's lifecycle. */
export interface AppServerTransport {
  connect(listener: TransportListener): Promise<void>;
  send(message: string): Promise<void>;
  close(): Promise<void>;
}

export type TransportConfig = {
  transport: CodexTransportMode;
  command: string;
  args: string[];
  daemonSocket?: string | null;
  readEnvironment: () => Promise<Record<string, string>>;
};
