import { workspaceAclAllows } from './workspace.js';

describe('workspaceAclAllows', () => {
  const alice = { id: 'alice', groups: ['eng'] };

  it('is open when the ACL is absent', () => {
    expect(workspaceAclAllows(undefined, alice)).toBe(true);
  });

  it('is open when both lists are absent', () => {
    expect(workspaceAclAllows({}, alice)).toBe(true);
  });

  it('is nobody when both lists are empty', () => {
    expect(workspaceAclAllows({ participants: [], groups: [] }, alice)).toBe(false);
  });

  it('is nobody when only an empty list is present', () => {
    expect(workspaceAclAllows({ participants: [] }, alice)).toBe(false);
  });

  it('matches a participant id', () => {
    expect(workspaceAclAllows({ participants: ['alice'] }, alice)).toBe(true);
  });

  it('matches a group', () => {
    expect(workspaceAclAllows({ groups: ['eng'] }, alice)).toBe(true);
  });

  it('denies a non-member', () => {
    expect(workspaceAclAllows({ participants: ['bob'], groups: ['ops'] }, alice)).toBe(false);
  });

  it('unions participants and groups', () => {
    expect(workspaceAclAllows({ participants: ['bob'], groups: ['eng'] }, alice)).toBe(true);
  });
});
