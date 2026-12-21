import type { Storage } from '../storage/Storage.js';
import { nowIso } from '../util/ids.js';

export interface ExternalSessionRecord {
  adapter: string;
  sessionId: string;
  lastInboundMessageId: string;
  updatedAt: string;
}

export class ExternalSessionStore {
  constructor(private readonly storage: Storage) {}

  private key(participantId: string, conversationId: string): string {
    return `external-agents/sessions/${participantId}/${conversationId}.json`;
  }

  async get(participantId: string, conversationId: string): Promise<ExternalSessionRecord | null> {
    return this.storage.readJson<ExternalSessionRecord>(this.key(participantId, conversationId));
  }

  async save(
    participantId: string,
    conversationId: string,
    record: Omit<ExternalSessionRecord, 'updatedAt'>,
  ): Promise<ExternalSessionRecord> {
    const saved: ExternalSessionRecord = { ...record, updatedAt: nowIso() };
    await this.storage.writeJson(this.key(participantId, conversationId), saved);
    return saved;
  }

  async delete(participantId: string, conversationId: string): Promise<void> {
    await this.storage.delete(this.key(participantId, conversationId));
  }
}
