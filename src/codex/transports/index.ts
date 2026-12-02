import { SharedDaemonTransport } from "./shared-daemon.js";
import { StdioTransport } from "./stdio.js";
import type { AppServerTransport, TransportConfig } from "./types.js";

export function createTransport(config: TransportConfig): AppServerTransport {
  switch (config.transport) {
    case "stdio": return new StdioTransport(config);
    case "shared-daemon": return new SharedDaemonTransport(config);
    case "websocket": throw new Error("Generic websocket transport is not implemented. Use stdio or shared-daemon.");
  }
}
