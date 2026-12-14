/**
 * PostgreSQL image used by every integration test.
 *
 * Pinned to a minor release so test behavior only changes when this line
 * changes. Bump it deliberately and note the reason in the commit message.
 */
export const POSTGRES_IMAGE = "postgres:18.7-alpine";
