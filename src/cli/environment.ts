/**
 * The CLI's configuration module: the only place that reads environment
 * variables (Biome's `noProcessEnv` rule is relaxed for this file alone).
 * Everything else receives the values it needs as parameters.
 */
export interface CliEnvironment {
  /**
   * A snapshot of the environment. Backfill commands receive only an
   * allow-list of it (see `src/runner/environment.ts`).
   */
  readonly variables: Readonly<Record<string, string | undefined>>;
  /** `NO_COLOR` is set (https://no-color.org). */
  readonly noColor: boolean;
  /** `FORCE_COLOR` is set to something other than `0`. */
  readonly forceColor: boolean;
  /** File GitHub Actions shows as the job summary, if running there. */
  readonly stepSummary: string | undefined;
}

export function readEnvironment(): CliEnvironment {
  const variables = { ...process.env };
  const forceColor = variables["FORCE_COLOR"];
  const noColor = variables["NO_COLOR"];
  const stepSummary = variables["GITHUB_STEP_SUMMARY"];
  return {
    variables,
    noColor: noColor !== undefined && noColor !== "",
    forceColor: forceColor !== undefined && forceColor !== "0",
    stepSummary:
      stepSummary === undefined || stepSummary === "" ? undefined : stepSummary,
  };
}
