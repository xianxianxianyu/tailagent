import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import {
  formatEndpoint,
  isBenchmarkOrFakeProxyIp,
  isInviteId,
  isTailscaleIp,
  noopLogger,
  sanitizePublicAlias,
  type DiscoveredLanInvite,
  type DiscoveredPeer,
  type InviteId,
  type Logger,
  type PeerId,
} from '../types.ts';

export const MDNS_MULTICAST_ADDR = '224.0.0.251';
export const MDNS_PORT = 5353;
export const TAILAGENT_SERVICE_TYPE = '_tailagent._tcp.local';

export const DNS_TYPE_A = 1;
export const DNS_TYPE_PTR = 12;
export const DNS_TYPE_TXT = 16;
export const DNS_TYPE_SRV = 33;
export const DNS_CLASS_IN = 1;
const DNS_CLASS_FLUSH = 0x8001;

export interface DnsQuestion {
  readonly name: string;
  readonly type: number;
  readonly classCode: number;
}

export type DnsRecordData =
  | { readonly kind: 'ptr'; readonly target: string }
  | { readonly kind: 'srv'; readonly priority: number; readonly weight: number; readonly port: number; readonly target: string }
  | { readonly kind: 'txt'; readonly entries: readonly string[] }
  | { readonly kind: 'a'; readonly address: string }
  | { readonly kind: 'raw'; readonly data: Uint8Array };

export interface DnsResourceRecord {
  readonly name: string;
  readonly type: number;
  readonly classCode: number;
  readonly ttl: number;
  readonly data: DnsRecordData;
}

export interface DnsPacket {
  readonly id: number;
  readonly flags: number;
  readonly questions: readonly DnsQuestion[];
  readonly answers: readonly DnsResourceRecord[];
  readonly additionals: readonly DnsResourceRecord[];
}

function encodeDnsName(name: string): Buffer {
  const clean = name.replace(/\.+$/, '');
  if (!clean) return Buffer.from([0]);
  const labels = clean.split('.');
  const parts: Buffer[] = [];
  for (const label of labels) {
    const encoded = Buffer.from(label, 'utf8');
    if (encoded.byteLength === 0 || encoded.byteLength > 63) {
      throw new Error(`Invalid DNS label length: ${label}`);
    }
    parts.push(Buffer.from([encoded.byteLength]), encoded);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function decodeDnsName(buf: Buffer, startOffset: number): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let offset = startOffset;
  let nextOffset = startOffset;
  let jumped = false;
  let hops = 0;

  while (offset < buf.byteLength) {
    if (++hops > 128) {
      throw new Error('DNS pointer loop detected');
    }
    const len = buf.readUInt8(offset);
    if (len === 0) {
      if (!jumped) nextOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.byteLength) {
        throw new Error('Truncated DNS compression pointer');
      }
      const ptr = ((len & 0x3f) << 8) | buf.readUInt8(offset + 1);
      if (!jumped) nextOffset = offset + 2;
      offset = ptr;
      jumped = true;
      continue;
    }
    if ((len & 0xc0) !== 0) {
      throw new Error('Unsupported DNS label type');
    }
    offset += 1;
    if (offset + len > buf.byteLength) {
      throw new Error('Truncated DNS label');
    }
    labels.push(buf.subarray(offset, offset + len).toString('utf8'));
    offset += len;
    if (!jumped) nextOffset = offset;
  }

  return { name: labels.join('.').toLowerCase(), nextOffset };
}

function encodeRecord(rec: DnsResourceRecord): Buffer {
  const nameBuf = encodeDnsName(rec.name);
  let rdata: Buffer;
  switch (rec.data.kind) {
    case 'ptr':
      rdata = encodeDnsName(rec.data.target);
      break;
    case 'srv': {
      const hdr = Buffer.alloc(6);
      hdr.writeUInt16BE(rec.data.priority, 0);
      hdr.writeUInt16BE(rec.data.weight, 2);
      hdr.writeUInt16BE(rec.data.port, 4);
      rdata = Buffer.concat([hdr, encodeDnsName(rec.data.target)]);
      break;
    }
    case 'txt': {
      const chunks: Buffer[] = [];
      for (const entry of rec.data.entries) {
        const bytes = Buffer.from(entry, 'utf8');
        if (bytes.byteLength > 255) continue;
        chunks.push(Buffer.from([bytes.byteLength]), bytes);
      }
      rdata = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.from([0]);
      break;
    }
    case 'a': {
      const octets = rec.data.address.split('.').map(Number);
      if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
        throw new Error(`Invalid IPv4 address for DNS A record: ${rec.data.address}`);
      }
      rdata = Buffer.from(octets);
      break;
    }
    case 'raw':
      rdata = Buffer.from(rec.data.data);
      break;
  }
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(rec.type, 0);
  fixed.writeUInt16BE(rec.classCode, 2);
  fixed.writeUInt32BE(rec.ttl >>> 0, 4);
  fixed.writeUInt16BE(rdata.byteLength, 8);
  return Buffer.concat([nameBuf, fixed, rdata]);
}

export function encodeDnsPacket(packet: DnsPacket): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(packet.id & 0xffff, 0);
  header.writeUInt16BE(packet.flags & 0xffff, 2);
  header.writeUInt16BE(packet.questions.length, 4);
  header.writeUInt16BE(packet.answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(packet.additionals.length, 10);

  const qBufs = packet.questions.map((q) => {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(q.type, 0);
    tail.writeUInt16BE(q.classCode, 2);
    return Buffer.concat([encodeDnsName(q.name), tail]);
  });
  const aBufs = packet.answers.map(encodeRecord);
  const addBufs = packet.additionals.map(encodeRecord);
  return Buffer.concat([header, ...qBufs, ...aBufs, ...addBufs]);
}

function decodeRecord(buf: Buffer, startOffset: number): { record: DnsResourceRecord; nextOffset: number } {
  const { name, nextOffset: afterName } = decodeDnsName(buf, startOffset);
  if (afterName + 10 > buf.byteLength) {
    throw new Error('Truncated DNS resource record header');
  }
  const type = buf.readUInt16BE(afterName);
  const classCode = buf.readUInt16BE(afterName + 2);
  const ttl = buf.readUInt32BE(afterName + 4);
  const rdlen = buf.readUInt16BE(afterName + 8);
  const rdataStart = afterName + 10;
  const rdataEnd = rdataStart + rdlen;
  if (rdataEnd > buf.byteLength) {
    throw new Error('Truncated DNS resource record payload');
  }

  let data: DnsRecordData;
  if (type === DNS_TYPE_PTR) {
    data = { kind: 'ptr', target: decodeDnsName(buf, rdataStart).name };
  } else if (type === DNS_TYPE_SRV && rdlen >= 6) {
    data = {
      kind: 'srv',
      priority: buf.readUInt16BE(rdataStart),
      weight: buf.readUInt16BE(rdataStart + 2),
      port: buf.readUInt16BE(rdataStart + 4),
      target: decodeDnsName(buf, rdataStart + 6).name,
    };
  } else if (type === DNS_TYPE_TXT) {
    const entries: string[] = [];
    let pos = rdataStart;
    while (pos < rdataEnd) {
      const len = buf.readUInt8(pos);
      pos += 1;
      if (pos + len > rdataEnd) break;
      entries.push(buf.subarray(pos, pos + len).toString('utf8'));
      pos += len;
    }
    data = { kind: 'txt', entries };
  } else if (type === DNS_TYPE_A && rdlen === 4) {
    data = {
      kind: 'a',
      address: `${buf.readUInt8(rdataStart)}.${buf.readUInt8(rdataStart + 1)}.${buf.readUInt8(rdataStart + 2)}.${buf.readUInt8(rdataStart + 3)}`,
    };
  } else {
    data = { kind: 'raw', data: new Uint8Array(buf.subarray(rdataStart, rdataEnd)) };
  }

  return {
    record: { name, type, classCode, ttl, data },
    nextOffset: rdataEnd,
  };
}

export function decodeDnsPacket(buf: Buffer): DnsPacket {
  if (buf.byteLength < 12) {
    throw new Error('DNS packet shorter than header');
  }
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);

  let offset = 12;
  const questions: DnsQuestion[] = [];
  for (let i = 0; i < qdCount; i++) {
    const { name, nextOffset } = decodeDnsName(buf, offset);
    if (nextOffset + 4 > buf.byteLength) {
      throw new Error('Truncated DNS question');
    }
    questions.push({
      name,
      type: buf.readUInt16BE(nextOffset),
      classCode: buf.readUInt16BE(nextOffset + 2),
    });
    offset = nextOffset + 4;
  }

  const answers: DnsResourceRecord[] = [];
  for (let i = 0; i < anCount; i++) {
    const parsed = decodeRecord(buf, offset);
    answers.push(parsed.record);
    offset = parsed.nextOffset;
  }

  for (let i = 0; i < nsCount; i++) {
    offset = decodeRecord(buf, offset).nextOffset;
  }

  const additionals: DnsResourceRecord[] = [];
  for (let i = 0; i < arCount; i++) {
    const parsed = decodeRecord(buf, offset);
    additionals.push(parsed.record);
    offset = parsed.nextOffset;
  }

  return { id, flags, questions, answers, additionals };
}

export function listLocalLanIpv4s(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const out: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      if (isTailscaleIp(entry.address)) continue;
      if (isBenchmarkOrFakeProxyIp(entry.address)) continue;
      out.push(entry.address);
    }
  }
  return [...new Set(out)];
}

export function parseTxtMap(entries: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq === -1) continue;
    map.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return map;
}

export interface MdnsAdvertiseInfo {
  readonly peerId: PeerId;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly peerPort: number;
  readonly hosts?: readonly string[];
}

export interface MdnsInviteAdvert {
  readonly inviteId: InviteId;
  readonly roomAlias: string;
  readonly hostAlias: string;
  readonly expiresAt: number;
  readonly peerPort: number;
  readonly hosts?: readonly string[];
}

export function buildInviteAnnouncementPacket(invite: MdnsInviteAdvert, ttl: number): Buffer {
  const instance = `${invite.inviteId}.${TAILAGENT_SERVICE_TYPE}`;
  const target = `${invite.inviteId}.local`;
  const ips = invite.hosts && invite.hosts.length > 0 ? invite.hosts : listLocalLanIpv4s();
  const roomAlias = sanitizePublicAlias(invite.roomAlias, 'Room').slice(0, 40);
  const hostAlias = sanitizePublicAlias(invite.hostAlias, 'Host').slice(0, 32);
  const additionals: DnsResourceRecord[] = [
    {
      name: instance,
      type: DNS_TYPE_SRV,
      classCode: DNS_CLASS_FLUSH,
      ttl,
      data: { kind: 'srv', priority: 0, weight: 0, port: invite.peerPort, target },
    },
    {
      name: instance,
      type: DNS_TYPE_TXT,
      classCode: DNS_CLASS_FLUSH,
      ttl,
      data: {
        kind: 'txt',
        entries: [
          'v=2',
          'kind=invite',
          `inv=${invite.inviteId}`,
          `room=${roomAlias}`,
          `host=${hostAlias}`,
          `exp=${Math.floor(invite.expiresAt / 1000)}`,
          `port=${invite.peerPort}`,
        ],
      },
    },
    ...ips.map((ip): DnsResourceRecord => ({
      name: target,
      type: DNS_TYPE_A,
      classCode: DNS_CLASS_FLUSH,
      ttl,
      data: { kind: 'a', address: ip },
    })),
  ];

  return encodeDnsPacket({
    id: 0,
    flags: 0x8400,
    questions: [],
    answers: [
      {
        name: TAILAGENT_SERVICE_TYPE,
        type: DNS_TYPE_PTR,
        classCode: DNS_CLASS_IN,
        ttl,
        data: { kind: 'ptr', target: instance },
      },
    ],
    additionals,
  });
}

export class MdnsDiscovery {
  private readonly logger: Logger;
  private readonly refreshIntervalMs: number;
  private readonly now: () => number;
  private readonly onUpdate?: (peers: readonly DiscoveredPeer[]) => void;
  private readonly onInviteUpdate?: (invites: readonly DiscoveredLanInvite[]) => void;
  private readonly onOutgoingPacket?: (packet: DnsPacket) => void;
  private readonly bindSocket: boolean;
  private readonly discovered = new Map<PeerId, DiscoveredPeer>();
  private readonly discoveredInvites = new Map<InviteId, DiscoveredLanInvite>();
  private readonly activeInvites = new Map<InviteId, MdnsInviteAdvert>();
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private info: MdnsAdvertiseInfo;
  private stopped = false;

  constructor(options: {
    readonly info: MdnsAdvertiseInfo;
    readonly refreshIntervalMs?: number;
    readonly logger?: Logger;
    readonly now?: () => number;
    readonly onUpdate?: (peers: readonly DiscoveredPeer[]) => void;
    readonly onInviteUpdate?: (invites: readonly DiscoveredLanInvite[]) => void;
    readonly onOutgoingPacket?: (packet: DnsPacket) => void;
    readonly bindSocket?: boolean;
  }) {
    this.info = options.info;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 15_000;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
    if (options.onUpdate) this.onUpdate = options.onUpdate;
    if (options.onInviteUpdate) this.onInviteUpdate = options.onInviteUpdate;
    if (options.onOutgoingPacket) this.onOutgoingPacket = options.onOutgoingPacket;
    this.bindSocket = options.bindSocket ?? true;
  }

  getPeers(): DiscoveredPeer[] {
    return [...this.discovered.values()];
  }

  getDiscoveredInvites(): DiscoveredLanInvite[] {
    const nowMs = this.now();
    let pruned = false;
    for (const [id, inv] of this.discoveredInvites) {
      if (inv.expiresAt <= nowMs) {
        this.discoveredInvites.delete(id);
        pruned = true;
      }
    }
    if (pruned) {
      this.onInviteUpdate?.([...this.discoveredInvites.values()]);
    }
    return [...this.discoveredInvites.values()];
  }

  isAdvertising(): boolean {
    const nowMs = this.now();
    for (const invite of this.activeInvites.values()) {
      if (invite.expiresAt > nowMs) return true;
    }
    return false;
  }

  updatePort(peerPort: number): void {
    this.info = { ...this.info, peerPort };
    for (const [id, invite] of this.activeInvites) {
      this.activeInvites.set(id, { ...invite, peerPort });
    }
  }

  updateProfile(input: { readonly displayName: string; readonly agentHandle: string }): void {
    // Stealth mode: never broadcast continuous profile/hostname updates over LAN mDNS.
    this.info = {
      ...this.info,
      displayName: input.displayName,
      agentHandle: input.agentHandle,
    };
  }

  setActiveInvites(invites: readonly MdnsInviteAdvert[]): void {
    const nowMs = this.now();
    const nextMap = new Map<InviteId, MdnsInviteAdvert>();
    for (const inv of invites) {
      if (inv.expiresAt > nowMs) {
        nextMap.set(inv.inviteId, {
          ...inv,
          peerPort: inv.peerPort || this.info.peerPort,
        });
      }
    }

    // Send goodbye (ttl=0) for removed or expired invites.
    for (const [id, prevInv] of this.activeInvites) {
      if (!nextMap.has(id)) {
        this.sendInvitePacket(prevInv, 0);
      }
    }

    // Send initial announcement for newly opened invites.
    const added: MdnsInviteAdvert[] = [];
    for (const [id, nextInv] of nextMap) {
      if (!this.activeInvites.has(id)) {
        added.push(nextInv);
      }
    }

    this.activeInvites.clear();
    for (const [id, nextInv] of nextMap) {
      this.activeInvites.set(id, nextInv);
    }

    for (const nextInv of added) {
      const ttl = Math.max(1, Math.min(120, Math.ceil((nextInv.expiresAt - nowMs) / 1000)));
      this.sendInvitePacket(nextInv, ttl);
    }

    this.syncAdvertiseTimer();
  }

  browseLanInvites(): void {
    if (this.stopped) return;
    this.pruneStale();
    this.sendQuery();
  }

  /** Test/codec entry point for feeding decoded/wire mDNS messages without a real multicast LAN. */
  ingestPacket(msg: Buffer, senderIp: string): void {
    this.handleMessage(msg, senderIp);
  }

  async start(): Promise<void> {
    if (this.socket || this.stopped || !this.bindSocket) return;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    socket.on('error', (err) => {
      this.logger.warn('mDNS socket error; continuing without LAN multicast', { error: err.message });
    });

    socket.on('message', (msg, rinfo) => {
      this.handleMessage(msg, rinfo.address);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        socket.once('error', onError);
        socket.bind(MDNS_PORT, '0.0.0.0', () => {
          socket.removeListener('error', onError);
          try {
            socket.addMembership(MDNS_MULTICAST_ADDR);
            socket.setMulticastTTL(255);
            socket.setMulticastLoopback(true);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });
      this.socket = socket;
      // Stealth by default: bind passively for listening only; emit ZERO packets until an invite opens or user browses.
      if (this.activeInvites.size > 0) {
        this.announceAllActiveInvites();
        this.syncAdvertiseTimer();
      }
    } catch (err) {
      try {
        socket.close();
      } catch {
        // Ignore close failure during fallback.
      }
      this.logger.warn('mDNS unavailable on this host; manual ta:// links remain enabled', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const invitesToClear = [...this.activeInvites.values()];
    this.activeInvites.clear();
    const socket = this.socket;
    this.socket = null;
    for (const inv of invitesToClear) {
      try {
        this.sendInvitePacketWithSocket(socket, inv, 0);
      } catch {
        // Best-effort goodbye packet.
      }
    }
    if (!socket) return;
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  private syncAdvertiseTimer(): void {
    if (this.activeInvites.size === 0 || this.stopped) {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      return;
    }
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.pruneStale();
        this.announceAllActiveInvites();
      }, this.refreshIntervalMs);
      this.timer.unref();
    }
  }

  private announceAllActiveInvites(): void {
    const nowMs = this.now();
    for (const [id, inv] of [...this.activeInvites]) {
      if (inv.expiresAt <= nowMs) {
        this.activeInvites.delete(id);
        this.sendInvitePacket(inv, 0);
        continue;
      }
      const ttl = Math.max(1, Math.min(120, Math.ceil((inv.expiresAt - nowMs) / 1000)));
      this.sendInvitePacket(inv, ttl);
    }
    if (this.activeInvites.size === 0) {
      this.syncAdvertiseTimer();
    }
  }

  private sendInvitePacket(invite: MdnsInviteAdvert, ttl: number): void {
    this.sendInvitePacketWithSocket(this.socket, invite, ttl);
  }

  private sendInvitePacketWithSocket(socket: dgram.Socket | null, invite: MdnsInviteAdvert, ttl: number): void {
    const packet = buildInviteAnnouncementPacket(invite, ttl);
    if (this.onOutgoingPacket) {
      try {
        this.onOutgoingPacket(decodeDnsPacket(packet));
      } catch {
        // Ignore observer errors.
      }
    }
    if (socket) {
      socket.send(packet, MDNS_PORT, MDNS_MULTICAST_ADDR);
    }
  }

  private sendQuery(): void {
    const packet = encodeDnsPacket({
      id: 0,
      flags: 0,
      questions: [{ name: TAILAGENT_SERVICE_TYPE, type: DNS_TYPE_PTR, classCode: DNS_CLASS_IN }],
      answers: [],
      additionals: [],
    });
    if (this.onOutgoingPacket) {
      try {
        this.onOutgoingPacket(decodeDnsPacket(packet));
      } catch {
        // Ignore observer errors.
      }
    }
    if (this.socket) {
      this.socket.send(packet, MDNS_PORT, MDNS_MULTICAST_ADDR);
    }
  }

  private handleMessage(msg: Buffer, senderIp: string): void {
    let packet: DnsPacket;
    try {
      packet = decodeDnsPacket(msg);
    } catch {
      return;
    }

    const wantsTailAgent = packet.questions.some(
      (q) =>
        q.name === TAILAGENT_SERVICE_TYPE &&
        (q.type === DNS_TYPE_PTR || q.type === 255),
    );
    if (wantsTailAgent && (packet.flags & 0x8000) === 0) {
      // Stealth by default: ONLY reply when at least one active invite window is open!
      if (this.activeInvites.size > 0) {
        this.announceAllActiveInvites();
      }
    }

    const allRecords = [...packet.answers, ...packet.additionals];
    const ptrInstances = new Map<string, number>();
    for (const rec of allRecords) {
      if (rec.name === TAILAGENT_SERVICE_TYPE && rec.data.kind === 'ptr') {
        ptrInstances.set(rec.data.target, rec.ttl);
      }
    }
    if (ptrInstances.size === 0) return;

    const srvByName = new Map<string, { port: number; target: string; ttl: number }>();
    const txtByName = new Map<string, Map<string, string>>();
    const addrsByHost = new Map<string, string[]>();

    for (const rec of allRecords) {
      if (rec.data.kind === 'srv') {
        srvByName.set(rec.name, { port: rec.data.port, target: rec.data.target, ttl: rec.ttl });
      } else if (rec.data.kind === 'txt') {
        txtByName.set(rec.name, parseTxtMap(rec.data.entries));
      } else if (rec.data.kind === 'a') {
        const list = addrsByHost.get(rec.name) ?? [];
        list.push(rec.data.address);
        addrsByHost.set(rec.name, list);
      }
    }

    let invitesChanged = false;
    const nowMs = this.now();
    for (const [instance, ptrTtl] of ptrInstances) {
      const txt = txtByName.get(instance);
      const version = txt?.get('v');
      const kind = txt?.get('kind');
      if (version === '2' && kind === 'invite') {
        const rawInvId = txt?.get('inv');
        if (!isInviteId(rawInvId) || this.activeInvites.has(rawInvId)) continue;

        const expSec = Number(txt?.get('exp') ?? '0');
        const expiresAt = Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : nowMs + 60_000;
        if (ptrTtl === 0 || expiresAt <= nowMs) {
          if (this.discoveredInvites.delete(rawInvId)) invitesChanged = true;
          continue;
        }

        const srv = srvByName.get(instance);
        const port = srv?.port ?? Number(txt?.get('port') ?? 0);
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

        const ips = srv ? (addrsByHost.get(srv.target) ?? []) : [];
        const safeIps = ips.filter((ip) => !isTailscaleIp(ip) && !isBenchmarkOrFakeProxyIp(ip));
        const host = safeIps[0] ?? senderIp;
        const allHosts = safeIps.length > 0 ? [...new Set(safeIps)] : [senderIp];
        const roomAlias = sanitizePublicAlias(txt?.get('room'), 'Room');
        const hostAlias = sanitizePublicAlias(txt?.get('host'), 'Host');

        this.discoveredInvites.set(rawInvId, {
          inviteId: rawInvId,
          roomAlias,
          hostAlias,
          host,
          port,
          endpoints: allHosts.map((h) => formatEndpoint(h, port)),
          expiresAt,
          lastSeenAt: nowMs,
        });
        invitesChanged = true;
      }
    }

    if (invitesChanged) {
      this.onInviteUpdate?.(this.getDiscoveredInvites());
    }
  }

  private pruneStale(): void {
    const nowMs = this.now();
    let changed = false;
    for (const [invId, inv] of this.discoveredInvites) {
      if (inv.expiresAt <= nowMs) {
        this.discoveredInvites.delete(invId);
        changed = true;
      }
    }
    if (changed) {
      this.onInviteUpdate?.([...this.discoveredInvites.values()]);
    }
    const cutoff = nowMs - Math.max(this.refreshIntervalMs * 4, 60_000);
    let peerChanged = false;
    for (const [peerId, peer] of this.discovered) {
      if (peer.lastSeenAt < cutoff) {
        this.discovered.delete(peerId);
        peerChanged = true;
      }
    }
    if (peerChanged) {
      this.onUpdate?.(this.getPeers());
    }
  }
}
