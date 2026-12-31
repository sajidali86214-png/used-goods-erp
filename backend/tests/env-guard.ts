// Runs FIRST in vitest.config.ts's setupFiles, before tests/setup.ts or any
// test file imports anything that could construct a PrismaClient (notably
// src/lib/prisma.ts, which builds one as a module-level side effect at
// import time against whatever DATABASE_URL happens to be set then). This
// file has no other imports, so nothing can race it — it is exactly the
// first code any Vitest worker in this project runs.

/**
 * The whole point: never let the test suite run against the live database
 * the owner uses day to day. TEST_DATABASE_URL must be set, and must be a
 * different database than DATABASE_URL, or the suite refuses to start.
 * Pulled out as a pure function (env passed in, not read from
 * `process.env` directly) purely so a test can exercise both failure cases
 * without needing to spawn a real separate process.
 */
export function assertSeparateTestDatabase(env: { TEST_DATABASE_URL?: string; DATABASE_URL?: string }): string {
  if (!env.TEST_DATABASE_URL) {
    throw new Error(
      "TEST_DATABASE_URL must be set to a separate test database before running tests — see backend/.env.example and backend/README.md. Tests never run against DATABASE_URL.",
    );
  }
  if (env.TEST_DATABASE_URL === env.DATABASE_URL) {
    throw new Error(
      "TEST_DATABASE_URL must not be the same value as DATABASE_URL — that would run the test suite against the live database.",
    );
  }
  return env.TEST_DATABASE_URL;
}

process.env.DATABASE_URL = assertSeparateTestDatabase(process.env);
