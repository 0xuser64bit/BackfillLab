#!/usr/bin/env node
import { createProgram } from "./program.ts";
import { readPackageVersion } from "./version.ts";

await createProgram({ version: readPackageVersion() }).parseAsync(process.argv);
