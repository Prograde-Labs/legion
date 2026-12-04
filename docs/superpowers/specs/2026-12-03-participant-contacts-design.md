# Participant Contacts and Groups — Design

**Date:** 2026-12-03
**Status:** Draft
**Roadmap item:** #7 (post-MVP wishlist, `012-post-mvp-roadmap.md`)
**Thread:** `repos/legion` on `main` (trunk workflow)

---

## 1. Problem

Participants can currently discover and message every other participant. `communicate`
accepts any `to` / `replyTo` ID, and `list_participants` returns the whole collective,
including retired participants. There is no way to say "this agent may only talk to these
participants" or "this department is the only thing this user can see."

The post-MVP roadmap item #7 asks for participant contact/group control:

- a grouping system for participants;
- directory visibility filtered per participant, reusing the "hidden = absent" pattern;
- enforcement on `communicate` targets, not just UI filtering.

## 2. Goals

- Add an optional outbound contact list to every participant.
- Add optional group tags to participants, and let a contact list reference groups so a
  participant can reach a whole set without enumerating it.
- Keep the current behavior for participants that have no contact list: open outbound.
- Filter `communicate` targets and the directory tools (`list_participants`,
  `get_participant`, `watch_participants`) by the caller's resolved contact set.
- Treat a non-contact as absent: no error that reveals existence.
- Make contact lists and group tags editable through ordinary management tools and the web
  UI.
- Keep contacts out of system routing: approval bubbling, `replyTo` delivery, service
  `errorNotify`, and connector delivery are unchanged.

## 3. Non-goals

- **Removing the operator concept.** Operators are still a separate effort; this design
  adds no new operator branches and applies contacts uniformly to every participant.
- **Inbound blocking.** A contact list restricts what a participant may initiate, not who
  may initiate to it.
- **Conversation-level visibility.** `list_conversations`, `get_conversation`, and the
  conversation watch tools keep their current viewer rules.
- **Approval / error routing.** System-driven deliveries bypass contacts.
- **First-class group entities.** Groups are emergent tags, not records with their own
  lifecycle.
- **Add/remove convenience tools.** The first version uses full-replacement setters.
- **Contact-list migration.** Absent fields preserve current behavior.

## 4. Data model

Add three optional fields to `BaseParticipant` in
`packages/types/src/participant.ts`:

```ts
export interface BaseParticipant {
  // existing fields...
  /** Group tags this participant belongs to. */
  groups?: string[];
  /** Participant IDs this participant may reach. */
  contacts?: string[];
  /** Group names this participant may reach. */
  contactGroups?: string[];
}
```

The fields persist with the participant JSON in `collective/participants/<id>.json` and
are loaded by `Collective.load`.

**Open vs restricted.** A participant is restricted when **either** `contacts` or
`contactGroups` is present. Both absent means open. The resolved set is the union of both
lists, plus the participant itself.

| Config                                   | Meaning                           |
| ---------------------------------------- | --------------------------------- |
| no `contacts`, no `contactGroups`        | open — may reach everyone         |
| `contacts: []`                           | restricted — may reach nobody     |
| `contacts: ['alice']`                    | restricted — may reach alice      |
| `contactGroups: ['engineering']`         | restricted — may reach that group |
| `contacts: ['alice'], contactGroups: []` | restricted — may reach alice      |

`groups` is independent of restriction: a participant can carry tags and still be open.

## 5. Resolution semantics

New module `packages/core/src/collective/directory.ts`, pure and unit-testable:

```ts
export function isRestricted(participant: BaseParticipant): boolean;

/** Self + reachable participants. Retired direct contacts are included; group members are active only. */
export function visibleIds(collective: Collective, viewerId: string): Set<string>;

/** Target must exist, be active, and be in visibleIds(sender). */
export function canCommunicate(collective: Collective, senderId: string, targetId: string): boolean;
```

Rules:

- `visibleIds` always includes `viewerId`.
- Open viewer: every participant ID, active or retired.
- Restricted viewer:
  - every existing participant ID in `contacts`, active or retired;
  - every **active** participant whose `groups` intersects `contactGroups`.
- Self is implicit; listing yourself in `contacts` is allowed but redundant.
- Group membership resolves to active participants only, everywhere.
- Status is **not** filtered inside `visibleIds`; directory tools apply the requested
  status filter afterwards.

## 6. Enforcement sites

| Site                 | File                                                 | Behaviour                                                                                                |
| -------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `list_participants`  | `packages/core/src/tools/management-tools.ts`        | Filter by `visibleIds`, then `status` and `groups`; add `groups` and `restricted` to each row.           |
| `get_participant`    | `packages/core/src/tools/management-tools.ts`        | Return the participant only when its ID is in `visibleIds`; otherwise `Participant not found: <id>`.     |
| `watch_participants` | `packages/core/src/tools/watch-participants-tool.ts` | Accept `status` and `groups`; emit only events for visible participants matching the filters.            |
| `communicate`        | `packages/core/src/tools/communicate-tool.ts`        | Validate both `to` and `replyTo` with `canCommunicate`; on failure return `Participant not found: <id>`. |
| `MessageRouter`      | `packages/core/src/runtime/MessageRouter.ts`         | Unchanged. Internal routing bypasses contacts.                                                           |

### `list_participants`

New arguments:

```ts
{
  status?: 'active' | 'retired' | 'all'; // default 'active'
  groups?: string[]; // OR filter on participant tags
}
```

Order of operations:

1. Start from `visibleIds(viewer)`.
2. Apply `status`: `active` keeps participants whose status is `active` (or absent);
   `retired` keeps only retired; `all` keeps both.
3. If `groups` is present, keep participants whose `groups` intersects the requested set.
   A participant with no tags does not match a group filter.

Output rows keep the existing shape and add:

```ts
{
  // existing id, name, type, status, middleware, middlewareRevision, operator (users)
  groups: string[]; // [] when absent
  restricted: boolean; // isRestricted(participant)
}
```

Defaulting to active is a deliberate behavior change: today retired participants are
returned by default. The e2e test that asserts a retired participant remains in the list
will pass `status: 'all'` (or `'retired'`).

### `get_participant`

- Open viewer: any participant by ID.
- Restricted viewer: self, active direct contacts, active group members, and retired
  direct contacts.
- A retired group member that is not a direct contact is **not** visible.
- Returns the full config, including the target's `contacts` and `contactGroups`. This may
  expose IDs the caller cannot itself see; accepted for management.

### `watch_participants`

New arguments mirror `list_participants`:

```ts
{
  status?: 'active' | 'retired' | 'all'; // default 'active'
  groups?: string[]; // OR filter
}
```

Filtering:

- `participant:active` events are emitted when the participant is in `visibleIds(viewer)`,
  matches the `status` filter, and matches the `groups` filter.
- `participant:retired` events are emitted for a participant that was visible before the
  event: self, a direct contact (any status), or a participant whose `groups` intersect
  `contactGroups` (regardless of current status). The `status` filter does **not** suppress
  retirement events, so a UI watching active participants can still remove a retired
  contact. The `groups` filter still applies.
- Events for participants outside the resolved set are dropped.

### `communicate`

Before calling `messageRouter.sendStream`:

- `to` must pass `canCommunicate(sender, to)`.
- `replyTo`, when present, must pass `canCommunicate(sender, replyTo)`.
- On failure, return `{ status: 'error', error: 'Participant not found: <id>' }` with the
  same shape the router already uses. This is the hidden = absent rule: the caller cannot
  probe for existence.
- Self is allowed.
- A retired participant is never messageable, even when it is a direct contact.

The check happens in the tool, before the router. Internal sends (approval bubbling,
`replyTo` response delivery, service errors, connector delivery) are unchanged.

## 7. Management tools and validation

Four new tools registered in `managementTools`
(`packages/core/src/tools/management-tools.ts`):

```ts
get_participant_groups({ participantId }) =>
  { participantId, groups: string[] }

set_participant_groups({ participantId, groups: string[] }) =>
  { participantId, groups: string[] }

get_participant_contacts({ participantId }) =>
  { participantId, restricted: boolean, contacts: string[], contactGroups: string[] }

set_participant_contacts({
  participantId,
  contacts?: string[] | null,
  contactGroups?: string[] | null,
}) => { participantId, restricted: boolean, contacts: string[], contactGroups: string[] }
```

Semantics:

- `set_participant_groups` fully replaces `groups`; `[]` clears all tags.
- `set_participant_contacts` replaces each provided field. Omitted fields keep their
  current value; `null` clears the field; an array replaces it. Clearing both makes the
  participant open.
- Getters return empty arrays for absent fields, plus `restricted` for the contacts getter.

Also extend the existing participant tools:

- `create_agent`, `create_user`: accept optional `groups`, `contacts`, `contactGroups`.
  Absent fields mean open / no tags.
- `modify_agent`, `modify_user`: accept the same fields. Omitted keeps the current value;
  `null` clears it; an array replaces it.

**Validation** (`packages/core/src/collective/directory.ts` or a sibling validator):

- `contacts` must be an array of non-empty strings. Every ID must be an existing
  participant, active or retired. During `create_*`, the participant being created is also
  allowed so it can list itself.
- `contactGroups` and `groups` must be arrays of non-empty strings after trimming.
  Duplicates are removed. Group names are case-sensitive and may contain spaces.
- Self in `contacts` is allowed but redundant.
- An unknown participant ID is an error; an unknown group name is not.
- Validation runs when a participant is created or modified and when the setters are called.
  Loaded configs are not re-validated at boot; a dangling ID simply resolves to nothing.

**Authorization.** These are ordinary management tools, gated by the caller's own tool
policy, consistent with `set_tool_policy`. They require the target participant to be in
`visibleIds(caller)`; self is always allowed. A restricted caller therefore cannot manage
participants outside its own address book.

## 8. Web UI

- `AgentEditor.vue` / `UserEditor.vue`:
  - load groups, contacts, and contact groups through `get_participant`;
  - groups tag input;
  - contacts multi-select populated from `list_participants` (the filtered roster) plus
    free-text ID entry, so a caller can add a participant it cannot currently see;
  - contact-groups tag input;
  - show whether the participant is open or restricted, with a clear-to-open action;
  - save through `modify_agent` / `modify_user` (which accept the new fields).
- `ParticipantsList.vue` / `ParticipantsView.vue`:
  - show group tags and a restricted/open indicator;
  - add `status` (`active` / `retired` / `all`) and group filters backed by the new tool
    arguments.
- `useParticipants` accepts optional filter arguments and passes them to
  `list_participants`.
- `TopologyMap.vue` and the composer recipient picker need no changes; they inherit the
  filtered roster.

## 9. Testing

**Directory unit** (`packages/core/src/collective/directory.test.ts`)

- Open participants see everyone; restricted participants see self, direct contacts, and
  active group members only.
- Retired direct contacts are visible; retired group members are not.
- Union of `contacts` and `contactGroups`.
- `canCommunicate` rejects non-contacts, retired direct contacts, and unknown IDs; allows
  self and active contacts.
- Group tags are case-sensitive and trimmed.

**Tool tests**

- `list_participants`: default active; `retired` and `all`; group OR filter; contact
  filter; `groups` and `restricted` fields.
- `get_participant`: visible active contact, visible retired direct contact, hidden
  non-contact, hidden retired group member, open viewer fetching anyone.
- `watch_participants`: filtered active events; filtered retirement events; group and
  status filters; non-contact events dropped.
- `communicate`: allowed `to`; denied `to`; denied `replyTo`; retired contact denied; self
  allowed; generic not-found error.
- New management tools: get/set groups; get/set contacts; clear to open; validation of
  unknown IDs, duplicate tags, empty names; visibility requirement.
- `create_agent` / `create_user` / `modify_agent` / `modify_user` accept the fields and
  apply keep / clear / replace semantics.

**Web tests**

- Editors load and save groups, contacts, and contact groups; free-text ID entry works.
- Participants list shows tags and restriction state; status and group filters call the
  tool with the right arguments.
- Existing roster/composer/topology tests still pass with the default-active behavior.

**E2E**

- Update the retired-participant assertion to request `status: 'all'` (or `'retired'`).
- Add a contact-restriction scenario: a participant with a contact list sees only those
  participants and cannot `communicate` to another.

**Gate**

`npm run format:check` → `npm run typecheck` → `npm test`, plus
`npm run test --workspace=packages/web` when touching the web package.

## 10. Risks

- **Behavior change:** `list_participants` defaults to active, so retired participants
  disappear from the UI unless a filter asks for them. Intentional; tests updated.
- **Hidden = absent:** an agent that knows a participant's ID from history receives
  `Participant not found` after losing contact access. Intentional, but can be confusing.
- **Stale group membership:** groups resolve to active members only, so a retired member
  stops being reachable without editing any list.
- **Config leakage:** `get_participant` for a visible participant returns its contact IDs,
  which may include participants the caller cannot see. Accepted for management.
- **Typo in a group name:** lenient group validation means a misspelled tag silently
  resolves to no members.
- **Race:** a contact list can change between the check and the send. Accepted; the check is
  a best-effort boundary, not a transaction.
- **No migration:** absent fields preserve current behavior; no stored config needs
  rewriting.

## 11. Rollout

1. Types: `groups`, `contacts`, `contactGroups` on `BaseParticipant`; tests.
2. `directory.ts` resolver and validation helpers; unit tests.
3. Enforcement in `communicate`, `list_participants`, `get_participant`,
   `watch_participants`; tool tests.
4. Management tools (`get`/`set` groups and contacts) and `create_*` / `modify_*` field
   support; tests.
5. Web UI editors, list filters, badges; web tests.
6. E2E updates; docs and roadmap "Landed" block.

## 12. Deferred

- Add/remove convenience tools (`add_contacts`, `remove_contacts`, etc.).
- Removing the operator concept.
- Conversation-level visibility filtering.
- Inbound contact lists (`allowedFrom`).
- First-class group definitions, renaming, and cascading updates.
- Events when a participant's groups change.
- Per-contact capabilities (e.g. read-only vs messageable).
