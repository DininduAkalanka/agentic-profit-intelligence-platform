# agentic-profit-intelligence-platform

## ProfitGuard AI local development

The T01 demo pairs a synthetic invoice with its captured fields. The only API route is process liveness. The fixed Python mock runs independently.

### Start the demo

From the repository root with Docker Compose and the local Linux engine running:

```sh
docker compose up --build --detach --wait
```

Open [the invoice review page](http://127.0.0.1:3000/) or [the API health response](http://127.0.0.1:3001/api/v1/health). The first build downloads pinned dependencies. Only the ingress publishes host ports. Both services run as non-root users on an internal network. Stop the project with `docker compose down`.

### Check the TypeScript workspace

Use Node 24.23.0 and pnpm 12.21.0. Run these commands from the root. Set `NEXT_TELEMETRY_DISABLED=1` for native Next.js commands. Compose sets it automatically.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

The browser test starts its own web process on 127.0.0.1:3000. Stop Compose before running it. Playwright writes mobile, tablet and desktop screenshots under `test-results/`.

### Check the Python mock

The test image uses Python 3.12.16 and uv 0.13.12. After the build, the checks run with networking disabled.

```sh
docker build -t profitguard-t01-python:local services/intelligence
docker run --rm --network none profitguard-t01-python:local uv run --locked ruff check .
docker run --rm --network none profitguard-t01-python:local uv run --locked pyright
docker run --rm --network none profitguard-t01-python:local
docker run --rm --network none profitguard-t01-python:local uv run --locked python -m profitguard.mock
```

The mock emits a fixed invoice number and a null due date. Conflicting live or paid mode settings cause an error. This local scaffold uses synthetic data. Tenant authentication, database persistence, invoice approval and live inference are outside its scope.

### Check the T02 financial contracts

Run `pnpm test` for the synthetic financial examples, cross-language fixture checks and OpenAPI validation. Run `pnpm contracts:generate` after changing a wire definition. The suite compares generated content with the committed [v1 contracts](packages/contracts/v1). The OpenAPI document marks the manual-draft operation as planned.

The [financial domain package](packages/financial-domain/src/index.ts) takes two authorized, approved purchase revisions and their selected line IDs. It returns the original cost and quantity used for each unit price, a display percentage, an estimated cost difference and an increase flag. An unavailable comparison has a reason. The synthetic scope covers USD and LKR, explicitly mapped packs, known tax treatment and freight-excluded prices. The demo page continues to show the fixed invoice.
