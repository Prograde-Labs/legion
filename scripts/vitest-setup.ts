import { afterAll, afterEach } from 'vitest';

const inheritedDatabaseUrl = process.env.LEGION_DATABASE_URL;
delete process.env.LEGION_DATABASE_URL;

afterEach(() => {
  delete process.env.LEGION_DATABASE_URL;
});

afterAll(() => {
  if (inheritedDatabaseUrl === undefined) delete process.env.LEGION_DATABASE_URL;
  else process.env.LEGION_DATABASE_URL = inheritedDatabaseUrl;
});
