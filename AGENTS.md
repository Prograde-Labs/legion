# Contributing to Legion

## Treat participants equally

Legion is one persistent collective. Agents, users, services, and mocks all
participate through the same message model. A participant's type selects its
driver; it should rarely change what the collective lets that participant do.
Keep type-specific behavior at driver and connector boundaries. If an exception
is necessary, document why the shared path cannot handle it and test the
exception.

- Use `communicate` and the shared router for participant messaging. Connectors
  map external identities to participants; the core does not know about those
  identity providers.
- Apply the same authorization and approval rules to every participant. Use
  tool policies and the normal approval flow. Management operations are
  authorized tools behind `POST /api/execute`.
- Preserve conversation branches and persisted workspace compatibility. The
  active conversation is a path through a message tree.

## Working in the repo

- Start with [README.md](README.md) and [docs/testing.md](docs/testing.md).
  `npm ci` installs the locked dependencies; `npm run dev` starts the local app.
- Keep package boundaries: `types` defines shared types, `core` implements the
  collective, `runtime` hosts it, and `web` is a client.
- Use strict TypeScript, `import type` for type-only imports, and `.js` extensions
  for relative ESM imports. Leave generated `dist/` files alone.
- Run `npm run format:check`, `npm run typecheck`, then `npm test`.
  For web changes, also run `npm run test --workspace=packages/web`.
- The tracked `.legion/` participant profiles are the project's demo and
  development collective. Keep secrets and generated workspace state out of Git.
