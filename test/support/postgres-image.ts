/**
 * PostgreSQL image used by every integration test.
 *
 * Pinned to a minor release so test behavior only changes when this line
 * changes. Bump it deliberately and note the reason in the commit message.
 * See docs/architecture/decisions/0004-real-postgresql-via-testcontainers.md.
 */
export const POSTGRES_IMAGE = "postgres:18.7-alpine";
