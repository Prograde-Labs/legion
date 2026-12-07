import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from './Collective.js';
import {
  canCommunicate,
  isRestricted,
  parseContacts,
  parseGroups,
  parseStatusFilter,
  validateContactIds,
  visibleIds,
} from './directory.js';
import type { BaseParticipant, ParticipantConfig } from '@legion-collective/types';

function user(id: string, extra: Partial<BaseParticipant> = {}): ParticipantConfig {
  return {
    id,
    name: id,
    type: 'user',
    tools: {},
    status: 'active',
    ...extra,
  } as ParticipantConfig;
}

function collectiveWith(participants: ParticipantConfig[]): Collective {
  return new Collective(new MemoryStorage(), participants);
}

describe('isRestricted', () => {
  it('is open when both contact lists are absent', () => {
    expect(isRestricted(user('a'))).toBe(false);
  });

  it('is restricted when either contact list is present', () => {
    expect(isRestricted(user('a', { contacts: [] }))).toBe(true);
    expect(isRestricted(user('a', { contactGroups: ['eng'] }))).toBe(true);
  });

  it('validates contacts against the intended environment roster', async () => {
    const collective = collectiveWith([user('alice'), user('bob')]);
    await expect(validateContactIds(collective, ['bob'], [], 'dev')).resolves.toBeUndefined();
  });
});

describe('visibleIds', () => {
  it('an open viewer sees every participant, including retired ones', () => {
    const collective = collectiveWith([
      user('viewer'),
      user('active'),
      user('retired', { status: 'retired' }),
    ]);
    expect([...visibleIds(collective, 'viewer')].sort()).toEqual(['active', 'retired', 'viewer']);
  });

  it('a restricted viewer sees self, direct contacts, and active group members', () => {
    const collective = collectiveWith([
      user('viewer', { contacts: ['retired-contact'], contactGroups: ['eng'] }),
      user('retired-contact', { status: 'retired' }),
      user('eng-active', { groups: ['eng'] }),
      user('eng-retired', { groups: ['eng'], status: 'retired' }),
      user('stranger'),
    ]);
    expect([...visibleIds(collective, 'viewer')].sort()).toEqual([
      'eng-active',
      'retired-contact',
      'viewer',
    ]);
  });

  it('empty contacts means nobody but self', () => {
    const collective = collectiveWith([user('viewer', { contacts: [] }), user('other')]);
    expect([...visibleIds(collective, 'viewer')]).toEqual(['viewer']);
  });

  it('unions direct contacts with group members', () => {
    const collective = collectiveWith([
      user('viewer', { contacts: ['direct'], contactGroups: ['eng'] }),
      user('direct'),
      user('member', { groups: ['eng'] }),
      user('other'),
    ]);
    expect([...visibleIds(collective, 'viewer')].sort()).toEqual(['direct', 'member', 'viewer']);
  });
});

describe('canCommunicate', () => {
  it('allows self and active visible contacts', () => {
    const collective = collectiveWith([user('viewer', { contacts: ['friend'] }), user('friend')]);
    expect(canCommunicate(collective, 'viewer', 'viewer')).toBe(true);
    expect(canCommunicate(collective, 'viewer', 'friend')).toBe(true);
  });

  it('rejects retired direct contacts, non-contacts, and unknown ids', () => {
    const collective = collectiveWith([
      user('viewer', { contacts: ['retired', 'missing'] }),
      user('retired', { status: 'retired' }),
      user('stranger'),
    ]);
    expect(canCommunicate(collective, 'viewer', 'retired')).toBe(false);
    expect(canCommunicate(collective, 'viewer', 'stranger')).toBe(false);
    expect(canCommunicate(collective, 'viewer', 'nobody')).toBe(false);
  });
});

describe('validation helpers', () => {
  it('parses status filters', () => {
    expect(parseStatusFilter(undefined)).toBe('active');
    expect(parseStatusFilter('all')).toBe('all');
    expect(() => parseStatusFilter('nope')).toThrow("status must be 'active', 'retired', or 'all'");
  });

  it('trims, dedupes, and rejects empty group names', () => {
    expect(parseGroups([' eng ', 'eng', 'ops'])).toEqual(['eng', 'ops']);
    expect(() => parseGroups([''])).toThrow('groups entries must be non-empty');
  });

  it('rejects empty contact ids and unknown ids', async () => {
    expect(parseContacts([' alice ', 'alice'])).toEqual(['alice']);
    expect(() => parseContacts([''])).toThrow('contacts entries must be non-empty');
    const collective = collectiveWith([user('alice'), user('bob')]);
    await expect(validateContactIds(collective, ['nobody'])).rejects.toThrow(
      'Unknown participant id in contacts: nobody',
    );
    await expect(validateContactIds(collective, ['self'], ['self'])).resolves.toBeUndefined();
  });
});

describe('validateContactIds environment roster', () => {
  it('accepts ids visible in the target environment', async () => {
    const collective = await Collective.load(new MemoryStorage(), { environment: 'dev' });
    await collective.addEnv({ id: 'alice', name: 'Alice', type: 'user', tools: {} }, 'dev');
    await expect(validateContactIds(collective, ['alice'], [], 'dev')).resolves.toBeUndefined();
  });

  it('rejects ids that exist only in another environment', async () => {
    const storage = new MemoryStorage();
    await storage.writeJson('collective/participants/bob.prod.json', {
      id: 'bob',
      name: 'Bob',
      type: 'user',
      tools: {},
    });
    const collective = await Collective.load(storage, { environment: 'dev' });
    await expect(validateContactIds(collective, ['bob'], [], 'dev')).rejects.toThrow(
      /Unknown participant id/,
    );
  });
});
