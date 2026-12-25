import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { parsePublicNodeInfo } from '../protocol.ts';
import {
  formatEndpoint,
  isRecord,
  isTaggedTailscaleLogin,
  isTailscaleIp,
  noopLogger,
  normalizeRemoteIp,
  type DiscoveredPeer,
  type Logger,
  type PublicNodeInfo,
  type TailscalePeerSummary,
  type TailscaleStatus,
  type TailscaleWhoIsResult,
} from '../types.ts';

const execFileAsync = promisify(execFile);

export function buildTailscaleExecEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const term = baseEnv.TERM?.trim();
  return {
    ...baseEnv,
    TERM: term && term.length > 0 ? term : 'xterm-256color',
  };
}

const MACOS_TAILSCALE_BINS: readonly string[] = [
  posix.join('/', 'opt', 'homebrew', 'bin', 'tailscale'),
  posix.join('/', 'usr', 'local', 'bin', 'tailscale'),
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
];
const LINUX_LOCALAPI_SOCK = '/var/run/tailscale/tailscaled.sock';

export function resolveTailscaleCandidateBins(options?: {
  readonly explicitBin?: string;
  readonly platform?: NodeJS.Platform;
  readonly pathExists?: (path: string) => boolean;
}): string[] {
  if (options?.explicitBin) return [options.explicitBin];
  const platform = options?.platform ?? process.platform;
  const pathExists = options?.pathExists ?? existsSync;
  const bins = ['tailscale'];
  if (platform === 'darwin') {
    for (const candidate of MACOS_TAILSCALE_BINS) {
      if (pathExists(candidate)) {
        bins.push(candidate);
      }
    }
  }
  return bins;
}

export interface TailscaleClient {
  getStatus(): Promise<TailscaleStatus>;
  whoIs(remoteIp: string, remotePort?: number): Promise<TailscaleWhoIsResult | null>;
}

function stripTrailingDot(value: string): string {
  return value.replace(/\.+$/, '');
}

function extractIpFromCidr(value: string): string {
  return value.split('/')[0] ?? value;
}

function parseUserLogins(raw: unknown): Map<number, string> {
  const logins = new Map<number, string>();
  if (!isRecord(raw)) return logins;
  for (const entry of Object.values(raw)) {
    if (!isRecord(entry)) continue;
    const id = entry.ID;
    const login = entry.LoginName;
    if (typeof id === 'number' && typeof login === 'string') {
      logins.set(id, login);
    }
  }
  return logins;
}

function readStringField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === 'string' ? val : '';
}

function readNumberField(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

function readIpArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === 'string');
}

export function parseTailscaleStatusJson(raw: unknown): TailscaleStatus {
  if (!isRecord(raw)) {
    return { available: false, backendState: 'invalid', peers: [], error: 'Invalid tailscale status JSON' };
  }
  const backendState = readStringField(raw, 'BackendState') || 'Unknown';
  const users = parseUserLogins(raw.User);
  const selfRaw = isRecord(raw.Self) ? raw.Self : undefined;
  let self: TailscaleStatus['self'];
  if (selfRaw) {
    const userId = readNumberField(selfRaw, 'UserID');
    self = {
      nodeId: readStringField(selfRaw, 'ID'),
      hostName: readStringField(selfRaw, 'HostName'),
      dnsName: stripTrailingDot(readStringField(selfRaw, 'DNSName')),
      userId,
      userLogin: users.get(userId) ?? '',
      tailscaleIps: readIpArray(selfRaw.TailscaleIPs),
    };
  }
  const peers: TailscalePeerSummary[] = [];
  if (isRecord(raw.Peer)) {
    for (const entry of Object.values(raw.Peer)) {
      if (!isRecord(entry)) continue;
      const userId = readNumberField(entry, 'UserID');
      const hasTags = Array.isArray(entry.Tags) && entry.Tags.length > 0;
      const rawUserLogin = users.get(userId) ?? '';
      const userLogin = hasTags && !rawUserLogin ? 'tagged-devices' : rawUserLogin;
      const isTagged = hasTags || isTaggedTailscaleLogin(userLogin);
      const shareeNode = entry.ShareeNode === true || (self !== undefined && self.userId !== 0 && userId !== self.userId);
      const sameAccount = !isTagged && self !== undefined && self.userId !== 0 && userId === self.userId && entry.ShareeNode !== true;
      peers.push({
        nodeId: readStringField(entry, 'ID'),
        hostName: readStringField(entry, 'HostName'),
        dnsName: stripTrailingDot(readStringField(entry, 'DNSName')),
        os: readStringField(entry, 'OS'),
        userId,
        userLogin,
        tailscaleIps: readIpArray(entry.TailscaleIPs),
        online: entry.Online === true,
        sameAccount,
        sharedPeer: isTagged || (shareeNode && !sameAccount),
      });
    }
  }
  return {
    available: backendState === 'Running',
    backendState,
    ...(self ? { self } : {}),
    peers,
  };
}

export function parseTailscaleWhoIsJson(raw: unknown, selfUserId: number): TailscaleWhoIsResult | null {
  if (!isRecord(raw)) return null;
  const node = isRecord(raw.Node) ? raw.Node : null;
  if (!node) return null;
  const userProfile = isRecord(raw.UserProfile) ? raw.UserProfile : null;
  const nodeId = readStringField(node, 'StableID') || String(readNumberField(node, 'ID') || '');
  if (!nodeId) return null;
  const userId = readNumberField(node, 'User') || (userProfile ? readNumberField(userProfile, 'ID') : 0);
  const hasTags = Array.isArray(node.Tags) && node.Tags.length > 0;
  const rawUserLogin = userProfile ? readStringField(userProfile, 'LoginName') : '';
  const userLogin = hasTags && !rawUserLogin ? 'tagged-devices' : rawUserLogin;
  const isTagged = hasTags || isTaggedTailscaleLogin(userLogin);
  const hostInfo = isRecord(node.Hostinfo) ? node.Hostinfo : null;
  const hostName = hostInfo ? readStringField(hostInfo, 'Hostname') : '';
  const dnsName = stripTrailingDot(readStringField(node, 'Name'));
  const addresses = readIpArray(node.Addresses).map(extractIpFromCidr);
  const sameAccount = !isTagged && selfUserId !== 0 && userId === selfUserId;
  return {
    nodeId,
    dnsName,
    hostName,
    userId,
    userLogin,
    addresses,
    sameAccount,
    sharedPeer: isTagged || !sameAccount,
  };
}

function queryLocalApiWhoIs(target: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: LINUX_LOCALAPI_SOCK,
        path: `/localapi/v0/whois?addr=${encodeURIComponent(target)}`,
        method: 'GET',
        headers: { Host: 'local-tailscaled.sock' },
        timeout: 4000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`LocalAPI whois HTTP ${String(res.statusCode)}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('LocalAPI whois timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

export class SystemTailscaleClient implements TailscaleClient {
  private readonly explicitBin?: string;
  private cachedSelfUserId = 0;

  constructor(tailscaleBin?: string) {
    if (tailscaleBin) {
      this.explicitBin = tailscaleBin;
    }
  }

  private candidateBins(): string[] {
    return resolveTailscaleCandidateBins(this.explicitBin ? { explicitBin: this.explicitBin } : undefined);
  }

  private async runJson(args: readonly string[]): Promise<unknown> {
    let lastError: unknown;
    for (const bin of this.candidateBins()) {
      try {
        const { stdout } = await execFileAsync(bin, [...args], {
          timeout: 5000,
          maxBuffer: 4 * 1024 * 1024,
          env: buildTailscaleExecEnv(),
        });
        return JSON.parse(stdout);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Tailscale CLI not available');
  }

  async getStatus(): Promise<TailscaleStatus> {
    try {
      const raw = await this.runJson(['status', '--json']);
      const parsed = parseTailscaleStatusJson(raw);
      if (parsed.self?.userId) {
        this.cachedSelfUserId = parsed.self.userId;
      }
      return parsed;
    } catch (err) {
      return {
        available: false,
        backendState: 'unavailable',
        peers: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async whoIs(remoteIp: string, remotePort?: number): Promise<TailscaleWhoIsResult | null> {
    const normalized = normalizeRemoteIp(remoteIp);
    if (!isTailscaleIp(normalized)) return null;
    if (!this.cachedSelfUserId) {
      await this.getStatus();
    }
    const target = remotePort && Number.isInteger(remotePort) && remotePort > 0
      ? (normalized.includes(':') ? `[${normalized}]:${remotePort}` : `${normalized}:${remotePort}`)
      : normalized;

    if (process.platform === 'linux' && existsSync(LINUX_LOCALAPI_SOCK)) {
      try {
        const raw = await queryLocalApiWhoIs(target);
        const parsed = parseTailscaleWhoIsJson(raw, this.cachedSelfUserId);
        if (parsed) return parsed;
      } catch {
        // Fall through to CLI whois.
      }
    }

    try {
      const raw = await this.runJson(['whois', '--json', normalized]);
      return parseTailscaleWhoIsJson(raw, this.cachedSelfUserId);
    } catch {
      return null;
    }
  }
}

export class TailnetDiscovery {
  private readonly client: TailscaleClient;
  private readonly defaultPeerPort: number;
  private readonly pollIntervalMs: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly onUpdate: (peers: readonly DiscoveredPeer[], status: TailscaleStatus) => void;
  private lastStatus: TailscaleStatus = { available: false, backendState: 'initializing', peers: [] };
  private discovered: DiscoveredPeer[] = [];
  private timer: NodeJS.Timeout | null = null;
  private inflight: AbortController | null = null;
  private stopped = false;

  constructor(options: {
    readonly client: TailscaleClient;
    readonly defaultPeerPort: number;
    readonly pollIntervalMs?: number;
    readonly logger?: Logger;
    readonly now?: () => number;
    readonly onUpdate: (peers: readonly DiscoveredPeer[], status: TailscaleStatus) => void;
  }) {
    this.client = options.client;
    this.defaultPeerPort = options.defaultPeerPort;
    this.pollIntervalMs = options.pollIntervalMs ?? 20_000;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
    this.onUpdate = options.onUpdate;
  }

  getStatus(): TailscaleStatus {
    return this.lastStatus;
  }

  getPeers(): DiscoveredPeer[] {
    return [...this.discovered];
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    await this.refresh();
    if (this.stopped) return;
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.inflight?.abort();
    this.inflight = null;
  }

  async refresh(): Promise<void> {
    if (this.stopped) return;
    this.inflight?.abort();
    const ac = new AbortController();
    this.inflight = ac;

    try {
      const status = await this.client.getStatus();
      if (this.stopped || ac.signal.aborted) return;
      this.lastStatus = status;

      const results = await Promise.all(
        status.peers.map(async (peer): Promise<DiscoveredPeer | null> => {
          const ipv4 = peer.tailscaleIps.find((ip) => !ip.includes(':')) ?? peer.tailscaleIps[0];
          if (!ipv4) return null;
          let hello: PublicNodeInfo | null = null;
          if (peer.online) {
            hello = await this.probeHello(ipv4, this.defaultPeerPort, ac.signal);
          }
          const displayName = hello?.displayName || peer.hostName || peer.dnsName || peer.nodeId;
          const port = hello?.peerPort ?? this.defaultPeerPort;
          return {
            source: 'tailnet',
            key: `tailnet:${peer.nodeId}`,
            ...(hello ? { peerId: hello.peerId, publicKey: hello.publicKey, agentHandle: hello.agentHandle } : {}),
            displayName,
            host: ipv4,
            port,
            endpoints: [formatEndpoint(ipv4, port)],
            online: peer.online,
            tailagentReachable: hello !== null,
            tailscaleNodeId: peer.nodeId,
            dnsName: peer.dnsName,
            os: peer.os,
            userLogin: peer.userLogin,
            sameAccount: peer.sameAccount,
            sharedPeer: peer.sharedPeer,
            lastSeenAt: this.now(),
          };
        }),
      );

      if (this.stopped || ac.signal.aborted) return;
      this.discovered = results.filter((item): item is DiscoveredPeer => item !== null);
      this.onUpdate(this.getPeers(), status);
    } catch (err) {
      if (!ac.signal.aborted) {
        this.logger.warn('Tailnet discovery refresh failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (this.inflight === ac) this.inflight = null;
    }
  }

  private async probeHello(host: string, port: number, outerSignal: AbortSignal): Promise<PublicNodeInfo | null> {
    const signal = AbortSignal.any([outerSignal, AbortSignal.timeout(1200)]);
    const url = host.includes(':')
      ? `http://[${host}]:${port}/tailagent-peer/hello`
      : `http://${host}:${port}/tailagent-peer/hello`;
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) return null;
      const body: unknown = await res.json();
      return parsePublicNodeInfo(body) ?? null;
    } catch {
      return null;
    }
  }
}
