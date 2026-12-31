import type { PlaneKind, TriggerSpec, Workdir } from "@tailagent/kernel";

export const DAEMON_PLANE: PlaneKind = "headless_core";

export interface TailagentDaemonConfig {
  homeDir: string;
  bindHost: string;
  httpPort: number;
  p2pPort: number;
  registeredWorkdirs: Workdir[];
  activeTriggers: TriggerSpec[];
}

export function createDefaultDaemonConfig(homeDir: string): TailagentDaemonConfig {
  return {
    homeDir,
    bindHost: "127.0.0.1",
    httpPort: 7421,
    p2pPort: 7420,
    registeredWorkdirs: [],
    activeTriggers: [],
  };
}

export * from "./server.ts";
export * from "./cli.ts";
