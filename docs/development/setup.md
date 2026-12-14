# Development setup

A fresh clone should reach a green `pnpm verify` with the steps below.

## Prerequisites

| Tool | Version | Why |
| --- | --- | --- |
| Node.js | 26.x (Active LTS), see [`.nvmrc`](../../.nvmrc) | Runtime; runs TypeScript sources directly |
| pnpm | any 12.x to bootstrap; the exact version comes from `packageManager` | Package manager |
| Docker (or a Docker-compatible runtime) | recent | Integration tests only |
| Git | any recent | Version control |

Install Node.js with a version manager that reads `.nvmrc` (for example
`nvm install && nvm use`, or `fnm use`). Install pnpm with `npm install -g
pnpm@12` or the [standalone installer](https://pnpm.io/installation). This
repository does not rely on Corepack. Whichever pnpm 12 you start with
downloads and uses the version pinned in `package.json` (pnpm's default
`pmOnFail: download` behavior).

## First run

```bash
git clone <repository-url> backfilllab
cd backfilllab
pnpm install --frozen-lockfile
pnpm verify                 # format, lint, typecheck, unit tests, build
pnpm test:integration       # needs Docker; first run pulls postgres:18.7-alpine
node dist/cli/main.js --help
```

`pnpm dev --help` runs the CLI from `src/` without building.

## Editor setup

- Install the Biome extension for your editor and make it the default
  formatter for TypeScript, JSON and Markdown. `biome.json` is the source of
  truth; `.editorconfig` covers other files.
- Use the workspace TypeScript version (`node_modules/typescript`) so the
  editor matches `pnpm typecheck`.

## Environment variables

None are required. Integration tests provision their own database and never
read connection strings from the environment. Testcontainers honors the
standard Docker variables (`DOCKER_HOST`, and `TESTCONTAINERS_*` settings) if
your Docker runtime needs them; see the
[Testcontainers configuration docs](https://node.testcontainers.org/configuration/).

## Dependency policy in practice

pnpm is configured for safe installs (see
[ADR 0003](../architecture/decisions/0003-pnpm-and-supply-chain-policy.md)):

- **`ERR_PNPM_IGNORED_BUILDS`** means a new dependency has an install
  script. Read the script, then record an explicit `true`/`false` decision
  with a one-line reason under `allowBuilds` in `pnpm-workspace.yaml`.
- **A just-published version is not picked up:** `minimumReleaseAge`
  requires versions to be at least one day old. This is intentional.
- **Wrong Node.js version:** `engineStrict` makes install fail; switch to
  the version in `.nvmrc`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Integration tests fail with "Could not start the postgres:... test container" | Start Docker and check `docker info`. Run `pnpm test:unit` to skip Docker-backed tests. |
| `Unsupported engine` during install | Use Node.js 26 (`nvm use`). |
| First integration run is slow | The PostgreSQL and Ryuk images are being pulled; later runs take seconds. |
| Debugging container startup | Run with `DEBUG=testcontainers*` to see Testcontainers' logs. |
