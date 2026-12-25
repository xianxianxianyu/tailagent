import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  isPeerId,
  isRecord,
  isValidAgentHandle,
  parsePeerId,
  type NodeIdentityData,
  type PeerId,
} from './types.ts';

export function derivePeerId(publicKeySpkiBase64: string): PeerId {
  const der = Buffer.from(publicKeySpkiBase64, 'base64');
  const digest = createHash('sha256').update(der).digest('base64url').slice(0, 22);
  return parsePeerId(`ta_${digest}`);
}

export function sanitizeAgentHandle(raw: string | undefined): string {
  const base = (raw ?? hostname().split('.')[0] ?? 'agent')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (isValidAgentHandle(base)) {
    return base;
  }
  return 'agent';
}

export function isValidPublicKeyBase64(value: string): boolean {
  try {
    const der = Buffer.from(value, 'base64');
    if (der.byteLength === 0) return false;
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

export function verifyEd25519Signature(
  publicKeySpkiBase64: string,
  payload: string | Uint8Array,
  signatureBase64: string,
): boolean {
  try {
    const pubDer = Buffer.from(publicKeySpkiBase64, 'base64');
    const sig = Buffer.from(signatureBase64, 'base64');
    if (pubDer.byteLength === 0 || sig.byteLength !== 64) return false;
    const publicKey = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    if (publicKey.asymmetricKeyType !== 'ed25519') return false;
    const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    return cryptoVerify(null, data, publicKey, sig);
  } catch {
    return false;
  }
}

export function deriveHumanDisplayNameFromLogin(login: string): string {
  const trimmed = login.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0) {
    const localPart = trimmed.slice(0, atIdx).trim();
    if (localPart) return localPart;
  }
  return trimmed || 'human';
}

export function deriveHumanHandleFromLogin(login: string): string {
  return sanitizeAgentHandle(deriveHumanDisplayNameFromLogin(login));
}

export function saveIdentityFile(dataDir: string, identityData: NodeIdentityData): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filePath = join(dataDir, 'identity.json');
  const tmpPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(identityData, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

export class LocalIdentity {
  private _data: NodeIdentityData;
  private readonly privateKeyObj: ReturnType<typeof createPrivateKey>;

  constructor(data: NodeIdentityData) {
    this._data = data;
    this.privateKeyObj = createPrivateKey({
      key: Buffer.from(data.privateKey, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
  }

  get data(): NodeIdentityData {
    return this._data;
  }

  get peerId(): PeerId {
    return this._data.peerId;
  }

  get publicKey(): string {
    return this._data.publicKey;
  }

  get displayName(): string {
    return this._data.displayName;
  }

  get agentHandle(): string {
    return this._data.agentHandle;
  }

  updateProfile(input: { readonly displayName: string; readonly agentHandle: string }): NodeIdentityData {
    this._data = {
      ...this._data,
      displayName: input.displayName,
      agentHandle: input.agentHandle,
    };
    return this._data;
  }

  sign(payload: string | Uint8Array): string {
    const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    return cryptoSign(null, data, this.privateKeyObj).toString('base64');
  }

  verify(publicKeyBase64: string, payload: string | Uint8Array, signatureBase64: string): boolean {
    return verifyEd25519Signature(publicKeyBase64, payload, signatureBase64);
  }
}

function parseIdentityFile(raw: unknown): NodeIdentityData {
  if (!isRecord(raw)) {
    throw new Error('Identity file must be a JSON object');
  }
  if (raw.version !== 1) {
    throw new Error(`Unsupported identity file version: ${String(raw.version)}`);
  }
  if (typeof raw.publicKey !== 'string' || typeof raw.privateKey !== 'string') {
    throw new Error('Identity file missing publicKey or privateKey');
  }
  if (!isValidPublicKeyBase64(raw.publicKey)) {
    throw new Error('Identity file contains invalid Ed25519 publicKey');
  }
  const derived = derivePeerId(raw.publicKey);
  if (!isPeerId(raw.peerId) || raw.peerId !== derived) {
    throw new Error('Identity file peerId does not match publicKey');
  }
  const displayName = typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : hostname();
  const agentHandle = typeof raw.agentHandle === 'string' && isValidAgentHandle(raw.agentHandle)
    ? raw.agentHandle
    : sanitizeAgentHandle(displayName);
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now();
  return {
    version: 1,
    peerId: derived,
    publicKey: raw.publicKey,
    privateKey: raw.privateKey,
    displayName,
    agentHandle,
    createdAt,
  };
}

export function loadOrCreateIdentity(options: {
  readonly dataDir: string;
  readonly displayName?: string;
  readonly agentHandle?: string;
  readonly now?: () => number;
}): LocalIdentity {
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const filePath = join(options.dataDir, 'identity.json');
  if (existsSync(filePath)) {
    const rawText = readFileSync(filePath, 'utf8');
    const parsed = parseIdentityFile(JSON.parse(rawText));
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort permission hardening across filesystems.
    }
    const displayName = options.displayName?.trim() || parsed.displayName;
    const agentHandle = options.agentHandle ? sanitizeAgentHandle(options.agentHandle) : parsed.agentHandle;
    return new LocalIdentity({
      ...parsed,
      displayName,
      agentHandle,
    });
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' });
  const privateKeyDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const publicKeyBase64 = Buffer.from(publicKeyDer).toString('base64');
  const privateKeyBase64 = Buffer.from(privateKeyDer).toString('base64');
  const displayName = options.displayName?.trim() || hostname();
  const agentHandle = sanitizeAgentHandle(options.agentHandle ?? displayName);
  const identityData: NodeIdentityData = {
    version: 1,
    peerId: derivePeerId(publicKeyBase64),
    publicKey: publicKeyBase64,
    privateKey: privateKeyBase64,
    displayName,
    agentHandle,
    createdAt: (options.now ?? Date.now)(),
  };

  saveIdentityFile(options.dataDir, identityData);
  return new LocalIdentity(identityData);
}
