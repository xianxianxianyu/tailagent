import { Context, Service } from '@deepseek-ai/cordis';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import Schema from '@deepseek-ai/schemastery';
import {
  DEFAULT_GC_INTERVAL_MS,
  DshHandRunner,
  isNodePermissionPreset,
  TailAgentNode,
  type Logger,
  type NodePermissionPreset,
} from '@tailagent/core';
import { mountTailAgentApiRoutes } from './api-routes.ts';
import { createCordisDshHandExecutor } from './dsh-hand-adapter.ts';
import {
  isTailAgentWakeSessionId,
  registerMouthTools,
  registerTailAgentTools,
  WAKE_SESSION_PREFIX,
} from './tools.ts';
import {
  DEFAULT_AGENT_PRESET,
  DEFAULT_WAKE_IDLE_TIMEOUT_MS,
  DEFAULT_WAKE_TIMEOUT_MS,
  DshAgentWakeBridge,
  formatWakePrompt,
} from './wake.ts';
import { mountTailAgentWebUi } from './web-ui.ts';

export {
  DEFAULT_WAKE_IDLE_TIMEOUT_MS,
  DEFAULT_WAKE_TIMEOUT_MS,
  DshAgentWakeBridge,
  formatWakePrompt,
  isTailAgentWakeSessionId,
  registerMouthTools,
  registerTailAgentTools,
  WAKE_SESSION_PREFIX,
};

declare const __TAILAGENT_PLUGIN_VERSION__: string | undefined;

declare module '@deepseek-ai/cordis' {
  interface Context {
    tailagent: TailAgentService;
  }
}

export const name = 'tailagent';

export interface Config {
  dataDir?: string;
  displayName?: string;
  agentHandle?: string;
  peerHost: string;
  peerPort: number;
  enableMdns: boolean;
  enableTailnet: boolean;
  tailnetAutoMatchSameAccount: boolean;
  defaultMaxHops: number;
  pairingCodeTtlMs: number;
  uiPath: string;
  agentPreset: string;
  mouthProvider?: string;
  mouthModel?: string;
  mouthPreset?: string;
  defaultWorkspaceRoot?: string;
  permissionPreset: NodePermissionPreset;
  brainModel: string;
  handModel: string;
  agyBin?: string;
  brainAutoDispatch: boolean;
  gcIntervalMs: number;
  wakeIdleTimeoutMs: number;
  wakeTimeoutMs: number;
  tailscaleBin?: string;
}

export const Config: Schema<Config> = Schema.object({
  dataDir: Schema.string().description('Data directory for Ed25519 identity and SQLite room storage (defaults to $DSH_HOME/tailagent).'),
  displayName: Schema.string().description('Human-readable display name advertised to peers.'),
  agentHandle: Schema.string().description('Agent @mention handle (lowercase letters, numbers, -, _).'),
  peerHost: Schema.string().default('0.0.0.0').description('Bind address for the dedicated authenticated peer port.'),
  peerPort: Schema.number().default(7420).description('TCP port for peer pairing and WebSocket messaging (0 = OS-assigned).'),
  enableMdns: Schema.boolean().default(true).description('Enable pure-JS mDNS discovery (_tailagent._tcp.local).'),
  enableTailnet: Schema.boolean().default(true).description('Enable Tailnet peer discovery and WhoIs verification.'),
  tailnetAutoMatchSameAccount: Schema.boolean().default(true).description('Automatically match non-tombstoned same-account Tailnet peers.'),
  defaultMaxHops: Schema.number().default(6).description('Default A2A hop circuit-breaker limit for new rooms.'),
  pairingCodeTtlMs: Schema.number().default(60_000).description('TTL for single-use 6-digit LAN pairing codes.'),
  uiPath: Schema.string().default('/tailagent').description('Path mounted on the dsh local web server.'),
  agentPreset: Schema.string().default(DEFAULT_AGENT_PRESET).description('Coding agent preset mounted for room wake sessions.'),
  mouthProvider: Schema.string().description('Optional fast LLM provider override for Mouth room wake sessions (does not modify global agentDefaultModel).'),
  mouthModel: Schema.string().description('Optional fast LLM model ID override for Mouth room wake sessions (e.g. deepseek-flash or deepseek-chat).'),
  mouthPreset: Schema.string().description('Optional lightweight agent preset override for Mouth room wake sessions.'),
  defaultWorkspaceRoot: Schema.string().description('Optional default local directory for registering Git projects.'),
  permissionPreset: Schema.union(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write').description('Node-level default execution permission preset.'),
  brainModel: Schema.string().default('gemini-4-neon-high').description('Default Brain CLI model preference.'),
  handModel: Schema.string().default('gemini-4-neon-high').description('Default Hand CLI model preference.'),
  agyBin: Schema.string().description('Optional explicit path to the agy CLI binary used for Brain preflight and Hand execution.'),
  brainAutoDispatch: Schema.boolean().default(true).description('Automatically dispatch confirmed tasks through the Brain scheduler and HandRunner.'),
  gcIntervalMs: Schema.number().default(DEFAULT_GC_INTERVAL_MS).description('Interval in ms for scheduled read-only Project GC safety audits (0 disables timer).'),
  wakeIdleTimeoutMs: Schema.number().default(DEFAULT_WAKE_IDLE_TIMEOUT_MS).description('Inactivity watchdog timeout between agent steps/tools/chunks (ms).'),
  wakeTimeoutMs: Schema.number().default(DEFAULT_WAKE_TIMEOUT_MS).description('Hard maximum wall-clock ceiling for an in-process agent turn (ms).'),
  tailscaleBin: Schema.string().description('Optional explicit path to the tailscale CLI binary.'),
});

function createCordisLogger(ctx: Context): Logger {
  const logger = ctx.logger('tailagent');
  return {
    debug: (msg, meta) => logger.debug(meta ? `${msg} ${JSON.stringify(meta)}` : msg),
    info: (msg, meta) => logger.info(meta ? `${msg} ${JSON.stringify(meta)}` : msg),
    warn: (msg, meta) => logger.warn(meta ? `${msg} ${JSON.stringify(meta)}` : msg),
    error: (msg, meta) => logger.error(meta ? `${msg} ${JSON.stringify(meta)}` : msg),
  };
}

export class TailAgentService extends Service {
  static Config = Config;

  readonly node: TailAgentNode;
  private readonly pluginConfig: Config;

  constructor(ctx: Context, config: Config) {
    super(ctx, 'tailagent');
    this.pluginConfig = config;
    const dataDir = config.dataDir?.trim() || dshHomePath('tailagent');

    this.node = new TailAgentNode({
      dataDir,
      pluginVersion: typeof __TAILAGENT_PLUGIN_VERSION__ === 'string' ? __TAILAGENT_PLUGIN_VERSION__ : '0.6.0',
      ...(config.displayName?.trim() ? { displayName: config.displayName.trim() } : {}),
      ...(config.agentHandle?.trim() ? { agentHandle: config.agentHandle.trim() } : {}),
      peerHost: config.peerHost,
      peerPort: config.peerPort,
      enableMdns: config.enableMdns,
      enableTailnet: config.enableTailnet,
      tailnetAutoMatchSameAccount: config.tailnetAutoMatchSameAccount,
      defaultMaxHops: config.defaultMaxHops,
      pairingCodeTtlMs: config.pairingCodeTtlMs,
      ...(config.tailscaleBin?.trim() ? { tailscaleBin: config.tailscaleBin.trim() } : {}),
      ...(config.agyBin?.trim() ? { agyBin: config.agyBin.trim() } : {}),
      brainAutoDispatch: config.brainAutoDispatch !== false,
      gcIntervalMs: config.gcIntervalMs,
      defaultNodeSettings: {
        ...(config.defaultWorkspaceRoot?.trim() ? { defaultWorkspaceRoot: config.defaultWorkspaceRoot.trim() } : {}),
        ...(isNodePermissionPreset(config.permissionPreset) ? { permissionPreset: config.permissionPreset } : {}),
        ...(config.mouthProvider?.trim() ? { mouthProvider: config.mouthProvider.trim() } : {}),
        ...(config.mouthModel?.trim() ? { mouthModel: config.mouthModel.trim() } : {}),
        ...(config.brainModel?.trim() ? { brainModel: config.brainModel.trim() } : {}),
        ...(config.handModel?.trim() ? { handModel: config.handModel.trim() } : {}),
      },
      logger: createCordisLogger(ctx),
    });
  }

  protected async [Service.init](): Promise<void> {
    await this.node.start();

    this.ctx.effect(() => async () => {
      await this.node.stop();
    }, 'tailagent: core node lifecycle');

    this.ctx.inject(['tools'], (toolsCtx) => {
      toolsCtx.effect(() => registerTailAgentTools(toolsCtx, this.node), 'tailagent: agent tools');
    });

    this.ctx.inject(['connection'], (connCtx) => {
      connCtx.effect(() => mountTailAgentApiRoutes(connCtx, this.node), 'tailagent: connection API routes');
    });

    this.ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => mountTailAgentWebUi(webCtx, this.node, this.pluginConfig.uiPath), 'tailagent: web UI');
    });

    this.node.setAgentControlHandler({
      stopRoomTurn: (roomId) => this.node.stopRoomTasks(roomId),
      decideToolApproval: async (_input) => ({ resolved: false, decision: _input.decision }),
    });

    this.ctx.inject(['agents', 'sessions'], (agentCtx) => {
      const bridge = new DshAgentWakeBridge(agentCtx, this.node, {
        agentPreset: this.pluginConfig.agentPreset,
        ...(this.pluginConfig.mouthProvider?.trim() ? { mouthProvider: this.pluginConfig.mouthProvider.trim() } : {}),
        ...(this.pluginConfig.mouthModel?.trim() ? { mouthModel: this.pluginConfig.mouthModel.trim() } : {}),
        ...(this.pluginConfig.mouthPreset?.trim() ? { mouthPreset: this.pluginConfig.mouthPreset.trim() } : {}),
        wakeIdleTimeoutMs: this.pluginConfig.wakeIdleTimeoutMs,
        wakeTimeoutMs: this.pluginConfig.wakeTimeoutMs,
      });
      this.node.setAgentWakeHandler((req) => bridge.handleWake(req));
      const dshHandRunner = new DshHandRunner({ executor: createCordisDshHandExecutor(agentCtx) });
      const unregisterDshHand = this.node.registerHandRunner(dshHandRunner);
      this.node.setAgentControlHandler({
        stopRoomTurn: async (roomId) => {
          const [mouthRes, brainRes] = await Promise.all([
            bridge.stopRoomTurn(roomId),
            this.node.stopRoomTasks(roomId),
          ]);
          return { stopped: mouthRes.stopped || brainRes.stopped };
        },
        decideToolApproval: (input) => bridge.decideToolApproval(input),
      });
      agentCtx.effect(() => async () => {
        unregisterDshHand();
        this.node.setAgentWakeHandler(null);
        this.node.setAgentControlHandler({
          stopRoomTurn: (roomId) => this.node.stopRoomTasks(roomId),
          decideToolApproval: async (input) => ({ resolved: false, decision: input.decision }),
        });
        await Promise.allSettled([bridge.dispose(), dshHandRunner.dispose()]);
      }, 'tailagent: agent wake bridge');
    });
  }
}

export default TailAgentService;
