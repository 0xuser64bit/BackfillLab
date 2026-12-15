/**
 * Environment variables a backfill process inherits from the shell that runs
 * BackfillLab. Everything else (cloud credentials, `DATABASE_URL` values for
 * real databases, tokens) is withheld unless a scenario names it explicitly.
 */
export const INHERITED_VARIABLES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  // Required for processes to start on Windows.
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
] as const;

/**
 * Variables BackfillLab sets for every backfill process. Scenarios may not
 * set or inherit them: they always point at the disposable database.
 */
export const RESERVED_VARIABLE =
  /^(DATABASE_URL|PG[A-Z]+|BACKFILLLAB(_[A-Z]+)?)$/;

export interface ChildConnection {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

export interface ChildEnvironmentInput {
  /** The environment BackfillLab itself runs with. */
  readonly parent: Readonly<Record<string, string | undefined>>;
  /** Extra variable names the scenario chose to pass through. */
  readonly inherit: readonly string[];
  /** Variables the scenario sets explicitly. */
  readonly variables: Readonly<Record<string, string>>;
  readonly connection: ChildConnection;
  readonly trial: string;
  readonly attempt: number;
}

/**
 * Builds the complete environment of a backfill process: a small allow-list
 * from the parent, the scenario's own variables, and connection settings
 * that point only at the disposable database (via the fault proxy).
 */
export function buildChildEnvironment(
  input: ChildEnvironmentInput,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of [...INHERITED_VARIABLES, ...input.inherit]) {
    const value = input.parent[name];
    if (value !== undefined && !RESERVED_VARIABLE.test(name)) {
      environment[name] = value;
    }
  }
  for (const [name, value] of Object.entries(input.variables)) {
    if (!RESERVED_VARIABLE.test(name)) {
      environment[name] = value;
    }
  }

  const { host, port, user, password, database } = input.connection;
  const url = new URL(`postgres://${host}:${port}`);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  url.searchParams.set("sslmode", "disable");

  return {
    ...environment,
    DATABASE_URL: url.toString(),
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGPASSWORD: password,
    PGDATABASE: database,
    PGSSLMODE: "disable",
    PGGSSENCMODE: "disable",
    BACKFILLLAB: "1",
    BACKFILLLAB_TRIAL: input.trial,
    BACKFILLLAB_ATTEMPT: String(input.attempt),
  };
}
