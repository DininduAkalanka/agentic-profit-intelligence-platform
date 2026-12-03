# agentic-profit-intelligence-platform

## ProfitGuard AI local development

The T01 demo pairs a synthetic invoice with its captured fields. The base demo exposes process liveness. The optional tenant stack below adds authenticated workspace operations. The fixed Python mock runs independently.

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

The mock emits a fixed invoice number and a null due date. Conflicting live or paid mode settings cause an error. This local scaffold uses synthetic data. The optional T03 stack adds verified identity and database persistence. Invoice approval and live inference are outside the demo.

### Check the T02 financial contracts

Run `pnpm test` for the synthetic financial examples, cross-language fixture checks and OpenAPI validation. Run `pnpm contracts:generate` after changing a wire definition. The suite compares generated content with the committed [v1 contracts](packages/contracts/v1). The OpenAPI document marks the manual-draft operation as planned.

The [financial domain package](packages/financial-domain/src/index.ts) takes two authorized, approved purchase revisions and their selected line IDs. It returns the original cost and quantity used for each unit price, a display percentage, an estimated cost difference and an increase flag. An unavailable comparison has a reason. The synthetic scope covers USD and LKR, explicitly mapped packs, known tax treatment and freight-excluded prices. The demo page continues to show the fixed invoice.

### Run the local tenant API

Use Node 24.23.0, pnpm 12.21.0 and the local Docker engine. From the repository root, run:

```sh
pnpm install --frozen-lockfile
pnpm db:local:init
docker compose -f compose.yaml -f compose.tenancy.yaml up --build -d
```

The database uses a named volume on the internal Docker network. A one-shot service applies the reviewed Prisma migrations with the migration login. The API receives the restricted database URL and the public verification key. The initializer keeps local passwords and two one-hour synthetic bearer tokens under the ignored `.tools/t03-local/` directory. Running it again renews the synthetic keys and tokens and preserves database passwords. Recreate the API service after renewal so it loads the new public key. The synthetic identities are `owner@example.test` and `reviewer@example.test`.

For example, run these PowerShell commands to create a workspace and list its members on loopback. The sample uses the local owner fixture.

```powershell
$headers = @{ Authorization = 'Bearer ' + (Get-Content -Raw .tools/t03-local/owner.token).Trim() }
$api = 'http://127.0.0.1:3001/api/v1'
$workspace = Invoke-RestMethod -Method Post -Uri "$api/tenants" -Headers $headers -ContentType 'application/json' -Body '{"name":"Demo workspace","timezone":"Asia/Colombo","currency":"USD"}'
Invoke-RestMethod -Uri "$api/tenants/$($workspace.id)/members" -Headers $headers
```

The [OpenAPI document](packages/contracts/v1/openapi.json) covers workspace creation, membership lists, one-use invitations, revocation and supplier reads. Invitation acceptance requires a verified email claim matching the intended recipient. Membership updates are audited in the same transaction. Bring the project down with `docker compose -f compose.yaml -f compose.tenancy.yaml down` to keep the database volume for the next session. The default T01 demo still runs with the base Compose file alone.

Run `pnpm test:integration` to start a separate disposable PostgreSQL cluster with generated passwords. The harness verifies clean migration and replay, two-tenant isolation, membership permissions, pool reuse and rollback, composite foreign keys and the 5.005% financial threshold. It cleans up its own container. Hosted identity, customer data and invoice approval are outside this local workflow.
