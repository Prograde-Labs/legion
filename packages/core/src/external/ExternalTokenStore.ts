import { randomBytes, randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { ConfigError } from '../errors/LegionError.js';
import type { SecretStore } from '../secrets/SecretStore.js';
import type { Storage } from '../storage/Storage.js';
import { nowIso } from '../util/ids.js';

const TOKENS_FILE = 'external-agents/tokens.json';
const TOKEN_PREFIX = 'legion_ext.';
const SECRET_KEY_PREFIX = 'external-agent-token:';

interface ExternalTokenRecord {
  tokenId: string;
  participantId: string;
  hash: string;
  secretKey: string;
  createdAt: string;
}

type TokenFile = Record<string, ExternalTokenRecord>;

export interface IssuedExternalToken {
  tokenId: string;
  participantId: string;
  token: string;
  createdAt: string;
}

export class ExternalTokenStore {
  constructor(
    private readonly storage: Storage,
    private readonly secrets?: SecretStore,
  ) {}

  private secretKey(tokenId: string): string {
    return `${SECRET_KEY_PREFIX}${tokenId}`;
  }

  private async readAll(): Promise<TokenFile> {
    return (await this.storage.readJson<TokenFile>(TOKENS_FILE)) ?? {};
  }

  async issue(participantId: string): Promise<IssuedExternalToken> {
    if (!this.secrets) {
      throw new ConfigError(
        'LEGION_SECRETS_KEY is required to issue external agent tokens and store the runner credential',
      );
    }
    const tokenId = randomUUID();
    const token = `${TOKEN_PREFIX}${tokenId}.${randomBytes(32).toString('base64url')}`;
    const hashed = await hash(token);
    const createdAt = nowIso();
    const secretKey = this.secretKey(tokenId);
    const record: ExternalTokenRecord = {
      tokenId,
      participantId,
      hash: hashed,
      secretKey,
      createdAt,
    };
    await this.secrets.setSecret(participantId, secretKey, token);
    let newRecordPersisted = false;
    try {
      await this.storage.withLock(TOKENS_FILE, async () => {
        const file = await this.readAll();
        const previous = Object.values(file).filter(
          (entry) => entry.participantId === participantId,
        );
        const next: TokenFile = {};
        for (const entry of Object.values(file)) {
          if (entry.participantId !== participantId) next[entry.tokenId] = entry;
        }
        next[tokenId] = record;
        await this.storage.writeJson(TOKENS_FILE, next);
        newRecordPersisted = true;
        for (const old of previous) {
          await this.secrets!.removeSecret(old.participantId, old.secretKey);
        }
      });
    } catch (err) {
      if (!newRecordPersisted) {
        await this.secrets.removeSecret(participantId, secretKey).catch(() => undefined);
      }
      throw err;
    }
    return { tokenId, participantId, token, createdAt };
  }

  async authenticate(token: string): Promise<{ participantId: string; tokenId: string } | null> {
    if (!token.startsWith(TOKEN_PREFIX)) return null;
    const rest = token.slice(TOKEN_PREFIX.length);
    const dot = rest.indexOf('.');
    if (dot <= 0) return null;
    const tokenId = rest.slice(0, dot);
    const file = await this.readAll();
    const record = file[tokenId];
    if (!record) return null;
    try {
      const valid = await verify(record.hash, token);
      return valid ? { participantId: record.participantId, tokenId } : null;
    } catch {
      return null;
    }
  }

  async getToken(participantId: string): Promise<string | null> {
    if (!this.secrets) return null;
    const file = await this.readAll();
    const record = Object.values(file).find((entry) => entry.participantId === participantId);
    if (!record) return null;
    return this.secrets.getSecret(participantId, record.secretKey);
  }

  async revoke(participantId: string): Promise<boolean> {
    const removed: ExternalTokenRecord[] = [];
    await this.storage.withLock(TOKENS_FILE, async () => {
      const file = await this.readAll();
      const next: TokenFile = {};
      for (const entry of Object.values(file)) {
        if (entry.participantId === participantId) removed.push(entry);
        else next[entry.tokenId] = entry;
      }
      await this.storage.writeJson(TOKENS_FILE, next);
    });
    if (this.secrets) {
      for (const record of removed) {
        await this.secrets.removeSecret(record.participantId, record.secretKey);
      }
    }
    return removed.length > 0;
  }
}
