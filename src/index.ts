/**
 * BackfillLab's public API: what scenario files import.
 *
 * ```ts
 * import { defineScenario } from "backfilllab";
 * ```
 */
export {
  defineScenario,
  FAULT_KINDS,
  type FaultKind,
  type InvariantDefinition,
  type ScenarioDefinition,
  type SetupStep,
  type WorkloadStatement,
} from "./scenario/definition.ts";
