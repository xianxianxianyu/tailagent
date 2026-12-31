#!/usr/bin/env node
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TailagentDaemon } from "./server.ts";

interface CliArgs {
  command: string;
  host: string;
  port: number;
  homeDir: string;
  url: string;
  allowedOrigins: string[];
}

export function parseCliArgs(argv: string[]): CliArgs {
  const command = argv[0] ?? "status";
  let host = "127.0.0.1";
  let port = 7421;
  let homeDir = path.join(os.homedir(), ".tailagent-home");
  let explicitUrl: string | null = null;
  const allowedOrigins: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--host" && argv[i + 1] !== undefined) {
      host = argv[++i]!;
    } else if (arg === "--port" && argv[i + 1] !== undefined) {
      const parsed = Number(argv[++i]!);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        port = parsed;
      }
    } else if (arg === "--home" && argv[i + 1] !== undefined) {
      homeDir = argv[++i]!;
    } else if (arg === "--url" && argv[i + 1] !== undefined) {
      explicitUrl = argv[++i]!;
    } else if (arg === "--allowed-origin" && argv[i + 1] !== undefined) {
      allowedOrigins.push(argv[++i]!);
    }
  }

  return {
    command,
    host,
    port,
    homeDir,
    url: explicitUrl ?? `http://${host}:${port}`,
    allowedOrigins,
  };
}

function pad(str: string, width: number): string {
  return str.length >= width ? str.slice(0, width - 1) + "…" : str.padEnd(width);
}

export async function runCli(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);

  if (args.command === "up") {
    const daemon = new TailagentDaemon({
      host: args.host,
      port: args.port,
      homeDir: args.homeDir,
      allowedOrigins: args.allowedOrigins,
    });
    const info = await daemon.start();
    process.stdout.write(
      `tailagentd listening on ${info.baseUrl} (home=${daemon.homeDir})\n`,
    );

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.stdout.write("\ntailagentd shutting down...\n");
      await daemon.stop();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    // Keep alive until signaled.
    await Promise.withResolvers<never>().promise;
    return 0;
  }

  if (args.command === "ps") {
    const res = await fetch(`${args.url}/api/panel`);
    if (!res.ok) {
      process.stderr.write(`Failed to fetch panel (${res.status}): ${await res.text()}\n`);
      return 1;
    }
    const data = (await res.json()) as {
      sessions: Array<{
        role: string;
        workspaceSlug: string;
        sessionId: string;
        semanticState: string;
        physicalState: string;
        todoCompleted: number;
        todoTotal: number;
        costUsd: number;
        title: string;
      }>;
    };
    const header = [
      pad("AGENT", 12),
      pad("WORKDIR", 18),
      pad("SESSION", 24),
      pad("STATUS", 22),
      pad("TODO", 7),
      pad("COST", 9),
      "TITLE",
    ].join(" ");
    process.stdout.write(`${header}\n`);
    for (const s of data.sessions) {
      const line = [
        pad(s.role, 12),
        pad(s.workspaceSlug, 18),
        pad(s.sessionId, 24),
        pad(`${s.semanticState}/${s.physicalState}`, 22),
        pad(`${s.todoCompleted}/${s.todoTotal}`, 7),
        pad(`$${s.costUsd.toFixed(4)}`, 9),
        s.title,
      ].join(" ");
      process.stdout.write(`${line}\n`);
    }
    return 0;
  }

  if (args.command === "status") {
    const [healthRes, wsRes, apprRes, planRes] = await Promise.all([
      fetch(`${args.url}/api/health`),
      fetch(`${args.url}/api/workspaces`),
      fetch(`${args.url}/api/approvals`),
      fetch(`${args.url}/api/plans?status=awaiting_confirm`),
    ]);
    if (!healthRes.ok) {
      process.stderr.write(`tailagentd unreachable at ${args.url} (${healthRes.status})\n`);
      return 1;
    }
    const health = (await healthRes.json()) as Record<string, unknown>;
    const ws = (await wsRes.json()) as { workspaces: Array<{ slug: string; kind: string; repoPath: string | null }> };
    const appr = (await apprRes.json()) as { approvals: unknown[] };
    const plans = (await planRes.json()) as { plans: unknown[] };

    process.stdout.write(`tailagentd: OK (${args.url})\n`);
    process.stdout.write(`home:       ${String(health.homeDir)}\n`);
    process.stdout.write(`workspaces: ${ws.workspaces.map((w) => w.slug).join(", ")}\n`);
    process.stdout.write(`approvals:  ${appr.approvals.length} pending\n`);
    process.stdout.write(`plans:      ${plans.plans.length} awaiting confirm\n`);
    return 0;
  }

  process.stderr.write(
    `Usage: tailagent <up|ps|status> [--host 127.0.0.1] [--port 7421] [--home <dir>] [--url <url>] [--allowed-origin <origin>]\n`,
  );
  return 2;
}

const isCliEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isCliEntrypoint) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
