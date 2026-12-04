import type { BaseParticipant } from '@legion-collective/types';
import type { Collective } from './Collective.js';

export type ParticipantStatusFilter = 'active' | 'retired' | 'all';

export function isRestricted(participant: BaseParticipant): boolean {
  return participant.contacts !== undefined || participant.contactGroups !== undefined;
}

export function parseStatusFilter(value: unknown): ParticipantStatusFilter {
  if (value === undefined) return 'active';
  if (value === 'active' || value === 'retired' || value === 'all') return value;
  throw new Error("status must be 'active', 'retired', or 'all'");
}

export function parseGroups(value: unknown, field = 'groups'): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const groups: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(`${field} entries must be strings`);
    const trimmed = item.trim();
    if (trimmed === '') throw new Error(`${field} entries must be non-empty`);
    if (!groups.includes(trimmed)) groups.push(trimmed);
  }
  return groups;
}

export function parseContacts(value: unknown, field = 'contacts'): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const contacts: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(`${field} entries must be strings`);
    const trimmed = item.trim();
    if (trimmed === '') throw new Error(`${field} entries must be non-empty`);
    if (!contacts.includes(trimmed)) contacts.push(trimmed);
  }
  return contacts;
}

export function validateContactIds(
  collective: Collective,
  contacts: string[],
  extraAllowed: string[] = [],
): void {
  const allowed = new Set(collective.list().map((participant) => participant.id));
  for (const id of extraAllowed) allowed.add(id);
  for (const id of contacts) {
    if (!allowed.has(id)) throw new Error(`Unknown participant id in contacts: ${id}`);
  }
}

function statusOf(participant: BaseParticipant): 'active' | 'retired' {
  return participant.status ?? 'active';
}

export function visibleIds(collective: Collective, viewerId: string): Set<string> {
  const viewer = collective.get(viewerId);
  const ids = new Set<string>([viewerId]);
  if (!viewer) return ids;
  if (!isRestricted(viewer)) {
    for (const participant of collective.list()) ids.add(participant.id);
    return ids;
  }
  for (const id of viewer.contacts ?? []) {
    if (collective.get(id)) ids.add(id);
  }
  const groups = new Set(viewer.contactGroups ?? []);
  if (groups.size > 0) {
    for (const participant of collective.listActive()) {
      if ((participant.groups ?? []).some((group) => groups.has(group))) {
        ids.add(participant.id);
      }
    }
  }
  return ids;
}

export function canCommunicate(
  collective: Collective,
  senderId: string,
  targetId: string,
): boolean {
  const target = collective.get(targetId);
  if (!target || statusOf(target) !== 'active') return false;
  return visibleIds(collective, senderId).has(targetId);
}
