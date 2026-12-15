import { createDatabaseManager } from "../database/manager.ts";
import type { PostgresServer } from "../database/server.ts";
import type { Scenario } from "../scenario/scenario.ts";
import type { ScenarioResult } from "./result.ts";
import { type RunEvent, runScenario } from "./run-scenario.ts";

export interface RunOptions {
  readonly scenarios: readonly Scenario[];
  readonly seed: number;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly parallelism: number;
  readonly trialBudget?: number;
  readonly exhaustive?: boolean;
  readonly only?: readonly string[];
  /** Overrides every scenario's `postgres.image`. */
  readonly image?: string;
  readonly startServer: (image: string) => Promise<PostgresServer>;
  readonly onEvent?: (event: RunEvent | ServerEvent) => void;
  readonly onOutput?: (
    trial: string,
    stream: "stdout" | "stderr",
    text: string,
  ) => void;
  readonly signal?: AbortSignal;
}

export type ServerEvent = {
  readonly type: "server";
  readonly image: string;
  readonly state: "starting" | "ready" | "stopping";
  readonly version?: string;
};

export interface RunOutcome {
  readonly results: readonly ScenarioResult[];
  readonly servers: readonly {
    readonly image: string;
    readonly version: string;
  }[];
}

/**
 * Runs scenarios one after another, starting one disposable PostgreSQL
 * server per image and stopping it (dropping everything) afterwards, also
 * when the run fails or is interrupted.
 */
export async function runAll(options: RunOptions): Promise<RunOutcome> {
  const byImage = new Map<string, Scenario[]>();
  for (const scenario of options.scenarios) {
    const image = options.image ?? scenario.postgres.image;
    byImage.set(image, [...(byImage.get(image) ?? []), scenario]);
  }

  const results = new Map<Scenario, ScenarioResult>();
  const servers: { image: string; version: string }[] = [];
  for (const [image, scenarios] of byImage) {
    options.signal?.throwIfAborted();
    options.onEvent?.({ type: "server", image, state: "starting" });
    const server = await options.startServer(image);
    try {
      const manager = await createDatabaseManager(server);
      try {
        servers.push({ image, version: manager.serverVersion });
        options.onEvent?.({
          type: "server",
          image,
          state: "ready",
          version: manager.serverVersion,
        });
        for (const scenario of scenarios) {
          options.signal?.throwIfAborted();
          results.set(
            scenario,
            await runScenario({
              manager,
              scenario,
              seed: options.seed,
              environment: options.environment,
              parallelism: options.parallelism,
              ...(options.trialBudget === undefined
                ? {}
                : { trialBudget: options.trialBudget }),
              ...(options.exhaustive === undefined
                ? {}
                : { exhaustive: options.exhaustive }),
              ...(options.only === undefined ? {} : { only: options.only }),
              ...(options.onEvent === undefined
                ? {}
                : { onEvent: options.onEvent }),
              ...(options.onOutput === undefined
                ? {}
                : { onOutput: options.onOutput }),
              ...(options.signal === undefined
                ? {}
                : { signal: options.signal }),
            }),
          );
        }
      } finally {
        await manager.close();
      }
    } finally {
      options.onEvent?.({ type: "server", image, state: "stopping" });
      await server.stop();
    }
  }

  // Report in the order the scenarios were given.
  return {
    results: options.scenarios.flatMap((scenario) => {
      const result = results.get(scenario);
      return result === undefined ? [] : [result];
    }),
    servers,
  };
}
