# Agentic Profit Intelligence Platform

**Agentic profit intelligence for finance and procurement teams**

The Agentic Profit Intelligence Platform is a multi-tenant software-as-a-service (SaaS) platform under development that aims to turn supplier invoices and purchasing records into reliable, actionable financial intelligence. It brings document review, cost reconciliation, normalized purchase-price comparisons and, ultimately, governed AI-assisted analysis into a single workflow.

The design separates probabilistic AI assistance from deterministic financial calculations and authorized business decisions. Financial results should be reproducible from source records; uncertain information should be reviewed, not invented.

![Stage](https://img.shields.io/badge/stage-development-blue) ![Node.js](https://img.shields.io/badge/Node.js-24.24.0-339933) ![TypeScript](https://img.shields.io/badge/TypeScript-5.9.3-3178C6) ![Python](https://img.shields.io/badge/Python-3.12-3776AB) ![PostgreSQL](https://img.shields.io/badge/database-PostgreSQL-4169E1)

> **Development status:** This review branch adds T04 manual invoice entry, reconciliation, approval, rejection and amendments to the T01–T03 local foundation. The demo uses synthetic sessions and data. Hosted identity, uploads and live inference remain planned.

## Contents

- [Business context](#business-context)
- [Capabilities and delivery status](#capabilities-and-delivery-status)
- [How the platform works](#how-the-platform-works)
- [System architecture](#system-architecture)
- [Agentic intelligence architecture](#agentic-intelligence-architecture)
- [Financial domain design](#financial-domain-design)
- [Data architecture](#data-architecture)
- [Technology stack](#technology-stack)
- [Repository structure](#repository-structure)
- [API reference](#api-reference)
- [Getting started](#getting-started)
- [Testing and quality engineering](#testing-and-quality-engineering)
- [Security and responsible AI](#security-and-responsible-ai)
- [Production readiness](#production-readiness)
- [Development roadmap](#development-roadmap)
- [Contributing](#contributing)
- [License](#license)

## Business context

### The problem

Organizations frequently review supplier invoices in spreadsheets, email threads and disconnected accounting systems. A purchasing cost can increase without immediately attracting attention, especially when suppliers change pack sizes, units or invoice formats. Manual comparisons may conceal the actual unit price; inconsistent tax treatment or missing quantities can produce misleading conclusions. Late detection leaves less time to investigate a cost increase or negotiate with a supplier.

| Business challenge | Intended platform response |
| --- | --- |
| Repetitive invoice data entry | Assisted document capture with source-based review |
| Hidden increases in purchasing costs | Like-for-like unit-price comparisons against approved historical records |
| Inconsistent units, packs and taxes | Explicit normalization and reconciliation; reject non-comparable records |
| Unclear reasons for cost alerts | Return calculation inputs, source revision IDs and reasons for unavailable comparisons |
| Fragmented financial visibility | Consolidated, tenant-scoped intelligence and reporting |
| Risk of uncontrolled AI automation | Bounded tools, explicit policy checks and human authorization |

### Who it is for

| User | Business need |
| --- | --- |
| Business owners and operations leaders | Understand cost pressures and prioritize investigations |
| Finance and accounts-payable teams | Review invoice evidence, reconcile totals and resolve discrepancies |
| Procurement managers | Identify supplier price changes and evaluate purchasing decisions |
| Controllers and analysts | Trace financial insights to approved records and calculation methods |
| Workspace administrators | Manage organization membership and access boundaries |

Initial target customers are proposed to be small and medium-sized retailers, wholesalers, distributors, food-service businesses and manufacturers with recurring supplier purchases. These are intended use cases, not claims about existing customers.

### Product scope

The platform focuses on purchase-cost intelligence and decision support. It is not a general ledger, statutory accounting system, payment processor or autonomous purchasing authority. Full gross-margin reporting requires validated revenue and cost-of-goods-sold data; invoice cost increases alone do not establish actual profit loss.

## Capabilities and delivery status

| Capability | Status on reviewed branch |
| --- | --- |
| Synthetic invoice and read-only field review | T01 — implemented scaffold |
| Process liveness endpoint | T01 — implemented |
| Offline Python synthetic invoice fixture | T01 — implemented, independent of web/API runtime |
| Versioned financial and API contracts | T02 — implemented |
| Invoice reconciliation and normalized purchase comparisons | T02 — implemented domain functions; not a complete user workflow |
| Local verified identity, organizations, members and invitations | T03 — implemented API foundation |
| Tenant-scoped supplier listing and PostgreSQL persistence | T03 — implemented local foundation |
| Supplier, product, unit mapping and invoice revision entities | Defined in Prisma schema; schema presence does not imply a complete CRUD API |
| Manual invoice entry, approval, rejection and amendments | T04 local browser and API workflow |
| Approved invoice CSV export | T05 local owner/admin API, with audit and cursor pagination |
| Invoice file upload (PDF, PNG, JPEG) | T05 local private storage for synthetic files; read only after a virus scan finds them clean |
| Virus scanning (ClamAV) | Opt-in `compose.scan.yaml`; the API streams each file to an isolated ClamAV daemon and records the verdict |
| Durable extraction jobs and internal worker API | T08 leases, fencing, retries and replay; a job runs only after its file is scanned clean |
| Extraction worker (LangGraph, no live model) | T08 — Python worker in Compose; reads only through the API and proposes drafts for review |
| PDF text reading | T09 — sandboxed parser gives numbered text lines, up to 10 pages |
| Photo and scanned PDF reading | T09 — RapidOCR in the same kind of sandbox, on this machine; turns sideways and upside-down pages |
| Draft values from clear labels | T09 — fixed rules propose the invoice number, date, currency and total, each with the line it came from |
| Encrypted backup and checked restore | T11 — local commands; a restore only goes into a new, separate copy |
| Speed test | T11 — local command that measures a throwaway synthetic copy; first results below |
| Live model extraction | Planned (T10, after approval) |
| Multi-agent orchestration and live model inference | Proposed; not implemented in reviewed scaffold |
| Margin dashboards, anomaly monitoring and procurement recommendations | Product direction; requires additional implementation and data |

## How the platform works

The intended business workflow is to collect an invoice, extract candidate fields, let an authorized reviewer resolve uncertainty, validate the financial record, compare it with eligible historical purchases and present evidence-backed findings. The current implementation demonstrates only the components identified in the delivery table.

```mermaid
flowchart LR
    A[Supplier invoice] --> B[Capture candidate fields]
    B --> C[Human review]
    C --> D[Validate and reconcile]
    D --> E[Approved revision]
    E --> F[Normalize purchase units]
    F --> G[Compare historical costs]
    G --> H[Evidence-backed insight]
    H --> I[Business decision]
```

*Target end-to-end workflow. T01 demonstrates the review interface; T02 provides financial logic; T03 provides identity and persistence foundations. The complete flow is not yet connected.*

## System architecture

### Current local deployment

The project is a TypeScript monorepo with a separate Python intelligence scaffold. Docker Compose provides a local ingress, web application and API. An optional overlay adds PostgreSQL and a one-time migration process. Shared contracts and financial functions live in workspace packages; the financial package is independently exercised by tests rather than presented as a live analysis endpoint.

```mermaid
flowchart TB
    U[Browser / local API client]
    subgraph HOST[Local Docker environment]
        N[NGINX ingress]
        subgraph NET[Internal network]
            W[Next.js web :3000]
            A[NestJS / Fastify API :3001]
            subgraph T03[Optional tenancy overlay]
                M[Prisma migration job]
                D[(PostgreSQL)]
                M --> D
            end
            A -->|Restricted runtime connection| D
        end
        N --> W
        N --> A
    end
    U -->|Loopback ports 3000 and 3001| N
    subgraph DEV[Separate development and test components]
        C[Versioned contracts]
        F[Financial domain functions]
        P[Python synthetic mock]
        T[Contract and financial tests]
        F --> C
        T --> F
        T --> C
    end
    A -.->|Shared definitions| C
```

The base stack does not require PostgreSQL or the Python container. The overlay enables tenant persistence and starts the extraction worker. The worker shares a private network with the API only, so it cannot reach the database, the web app or the internet. The optional scan overlay adds ClamAV; see [Virus scanning](#virus-scanning).

### Frontend architecture

The web application is built with Next.js App Router, React and TypeScript, with Tailwind CSS tooling. The current home page renders a fixed invoice and a parallel read-only field view, preserving an unknown due date rather than substituting a value. It includes a skip link, structured headings and a semantic line-item table. The web runtime is exposed through NGINX.

```mermaid
flowchart LR
    B[Browser] --> N[NGINX]
    N --> R[Next.js App Router]
    R --> P[Invoice review page]
    P --> S[Source invoice preview]
    P --> D[Read-only captured details]
```

For subsequent releases, introduce feature-oriented modules for document intake, review, supplier intelligence, dashboards and workspace administration. Server-side authorization remains mandatory even when the UI hides restricted controls. Use accessible keyboard interactions, loading and error states, explicit confidence indicators and source references for every suggested field.

### Backend architecture

The API uses NestJS with Fastify and TypeScript. The entry point constructs the application from environment-based settings and enables graceful shutdown. Prisma provides PostgreSQL access; `jose` supports token verification and Zod/shared contracts define validation boundaries. The tenant overlay supplies local public verification keys and a restricted database connection.

```mermaid
flowchart LR
    Q[HTTP request] --> A[NestJS / Fastify application]
    A --> H[Health endpoint]
    A --> I[Identity and access boundary]
    I --> T[Tenant operations]
    T --> P[Prisma persistence]
    P --> D[(PostgreSQL)]
    C[Shared contracts] -.-> A
```

This is a responsibility-level view, not a claim about every internal class. Keep transport, authorization, business rules and persistence separate. The application layer must select authorized historical revisions before invoking pure financial functions; those functions do not replace access checks.

### Architectural decisions

| Decision | Rationale | Trade-off |
| --- | --- | --- |
| pnpm monorepo | Coordinates web, API, contracts and financial changes | Workspace dependencies require disciplined build and version management |
| Independent Python scaffold | Provides a future boundary for extraction and AI tooling without forcing inference into the API | Cross-language contract compatibility must be tested |
| Deterministic finance package | Enables repeatable results and direct unit testing | Unsupported financial cases must fail explicitly |
| PostgreSQL and Prisma | Relational integrity, transactions and migrations suit tenant-owned financial records | Schema and SQL policies require careful review |
| NGINX and internal containers | Central local entry point with fewer exposed services | Production TLS, ingress scaling and deployment controls remain separate work |

## Agentic intelligence architecture

**Mostly target design.** Implemented today: a Python worker whose bounded LangGraph loop asks a provider for a draft, validates it and allows one repair. The worker first reads the text of a PDF or a photo in a sandbox; photos and scanned pages use a local text-recognition (OCR) model. The provider is a set of fixed rules, and there is no live language model yet. A live model provider, vector database, agent framework and queue have not been established by the reviewed files. The following architecture is a recommendation for future implementation, not a description of deployed services.

Prefer a bounded, stateful workflow over an unconstrained group of conversational agents. Start with one orchestrator and specialized capabilities; introduce independently deployed agents only when workload, ownership or evaluation results justify the complexity.

```mermaid
flowchart TB
    U[Authorized reviewer] --> API[Application API]
    API --> J[Durable job / workflow state]
    J --> O[Policy-aware orchestrator]
    O --> E[Document extraction capability]
    E --> V[Schema and evidence validation]
    V --> H{Review required?}
    H -->|Yes| R[Human review queue]
    R -->|Corrected fields| V
    H -->|No| G[Approval gate]
    R -->|Authorized approval after validation| G
    G -->|Approved| F[Deterministic financial tools]
    F --> C[Cost comparison and anomaly analysis]
    C --> X[Evidence-grounded explanation]
    X --> P[Policy and output checks]
    P --> UI[Findings and recommendations]
    G -->|Rejected| STOP[Record reason and stop]
    E -.-> L[Controlled model provider]
    X -.-> L
    F --> DB[(Authorized financial records)]
    O --> AUD[(Workflow and audit records)]
    P --> AUD
```

### Proposed agent responsibilities and boundaries

| Capability | Input and output | Guardrail |
| --- | --- | --- |
| Orchestrator | Job context → bounded next action | Explicit workflow transitions, timeout, retry and cost limits |
| Extraction | Invoice content → candidate fields and source locations | Structured output; unknown fields remain unknown; document content is untrusted |
| Validation | Candidate fields → discrepancies and review reasons | Deterministic schema, arithmetic and eligibility rules |
| Financial analysis | Authorized approved revisions → calculated metrics | Invoke exact financial tools; no model-generated arithmetic as authoritative data |
| Anomaly analysis | Verified metrics → prioritized findings | Thresholds and evidence; do not assert fraud from an anomaly |
| Explanation | Verified results → readable explanation | Cite source records and abstain on missing evidence |
| Recommendation | Findings → suggested follow-up | Advisory only; no payments, supplier commitments or autonomous approval |

### Workflow state and failure handling

```mermaid
stateDiagram-v2
    [*] --> Received
    Received --> Extracting
    Extracting --> NeedsReview: Candidate fields ready
    Extracting --> Failed: Processing failure
    NeedsReview --> Validating: Reviewer submits
    Validating --> NeedsReview: Missing or inconsistent fields
    Validating --> AwaitingApproval: Validated
    AwaitingApproval --> Approved: Authorized approval
    AwaitingApproval --> Rejected: Rejected
    Approved --> Analyzing
    Analyzing --> Completed
    Analyzing --> Failed: Bounded retries exhausted
    Rejected --> [*]
    Completed --> [*]
    Failed --> [*]
```

*Proposed lifecycle; these are not existing database status values.* Persist transitions with tenant ID, job ID, source revision, policy version and actor. Apply idempotent processing, bounded retries, dead-letter handling and explicit reprocessing. A failed AI call must never approve an invoice or overwrite an authoritative record. Use a provider adapter with structured output and model/version metadata; add retrieval only when grounded explanations genuinely require additional authorized documents. Do not give models unrestricted SQL, shell access or cross-tenant retrieval.

## Financial domain design

The financial package exposes `reconcileInvoice` and `comparePurchases`. Its design compares approved, eligible purchasing observations on a consistent basis. The caller is responsible for selecting authorized active revisions and historical baselines.

For a normalized quantity `q` and comparable net cost `c`:

```text
Unit cost = c / q
Percentage change = ((current unit cost - baseline unit cost) / baseline unit cost) × 100
Estimated cost impact = (current unit cost - baseline unit cost) × current quantity
```

The implementation retains exact intermediate values for threshold decisions and rounds returned presentation amounts. It validates comparable tenant, supplier, currency, product, base unit, tax treatment and chronological order. A missing baseline, incompatible basis or zero baseline must yield an unavailable result rather than a fabricated comparison. The supported synthetic scope is USD/LKR and explicit pack mappings with known tax treatment; freight is excluded from the comparison basis.

### Illustrative business example

| Observation | Earlier purchase | Current purchase |
| --- | ---: | ---: |
| Net cost | USD 100.00 | USD 120.00 |
| Comparable quantity | 50 kg | 50 kg |
| Unit cost | USD 2.00/kg | USD 2.40/kg |

The increase is **20%**, equivalent to an estimated additional USD 20 for the current quantity. With the domain function's default 5% threshold this would qualify as an increase alert, assuming all other eligibility conditions are met. This is a worked example, not captured customer data or an actual API response. The result measures purchase-cost impact, not net profit or realized savings.

The package returns baseline/current revision and line identifiers, cost and quantity inputs, unit costs, percentage change, estimated impact, alert status and reconciliation differences. Reasons for unavailable results should remain visible to downstream users. See [`packages/financial-domain/src/index.ts`](packages/financial-domain/src/index.ts) and [`reconcile.ts`](packages/financial-domain/src/reconcile.ts).

## Data architecture

PostgreSQL is the relational persistence foundation. The current [Prisma schema](services/api/prisma/schema.prisma) defines the following entities. The diagram shows relationships, not every physical constraint or column.

```mermaid
erDiagram
    ORGANIZATION ||--o{ MEMBERSHIP : contains
    ORGANIZATION ||--o{ INVITATION : issues
    ORGANIZATION ||--o{ AUDIT_EVENT : records
    ORGANIZATION ||--o{ SUPPLIER : owns
    ORGANIZATION ||--o{ PRODUCT : owns
    SUPPLIER ||--o{ UNIT_MAPPING : defines
    PRODUCT ||--o{ UNIT_MAPPING : maps
    MEMBERSHIP ||--o{ UNIT_MAPPING : approves
    SUPPLIER ||--o{ INVOICE : provides
    INVOICE ||--o{ INVOICE_REVISION : versions
    INVOICE_REVISION ||--o{ INVOICE_LINE : contains
    PRODUCT ||--o{ INVOICE_LINE : identifies
    UNIT_MAPPING o|--o{ INVOICE_LINE : normalizes
```

| Entity (Prisma name) | Responsibility |
| --- | --- |
| `Organization` | Tenant boundary, name, currency and timezone |
| `Membership` | Identity issuer/subject, role and active membership |
| `Invitation` | Recipient, assigned role, token hash, expiration and acceptance |
| `AuditEvent` | Tenant, actor, action, target, details and timestamp |
| `Supplier` | Tenant-owned supplier identity |
| `Product` | Tenant-owned product and reference unit |
| `UnitMapping` | Supplier/product pack conversion, version and approving member |
| `Invoice` | Supplier-linked purchasing document identity |
| `InvoiceRevision` | Revision number, invoice number, date, currency, total, discount, fees, approver, approval time and reason |
| `InvoiceLine` | Product, optional mapping, quantity, unit, amounts, tax treatment and comparable cost |

Key integrity choices include UUID identifiers, tenant-aware composite foreign keys and revision uniqueness. Invoice-line costs use `Decimal(16,2)` and base quantities use `Decimal(20,6)`; unit mapping factors use `Decimal(20,6)`. Membership identity is scoped by tenant, issuer and subject. The role enumeration contains `owner`, `admin`, `reviewer` and `viewer`. Consult migrations and API policy code for the exact permissions and database enforcement rules; role names alone are not an authorization matrix.

Future schema changes should introduce explicit workflow state, source document provenance, extraction runs, approval records and findings only after corresponding invariants and authorization rules have been specified. Do not infer that these exist from the conceptual workflow.

## Technology stack

Versions below are drawn from repository manifests, not recommendations to install the latest releases.

| Layer | Technology | Purpose |
| --- | --- | --- |
| Web | Next.js 16.4.6, React 19.3.1 | Review interface and web application |
| Styling | Tailwind CSS 4.3.5 | UI styling toolchain |
| Language | TypeScript 5.9.3, Node.js 24.24.0 | Shared types, API and web runtime |
| API | NestJS 12.6.3, Fastify 5.12.8 | HTTP application and transport |
| Validation and identity | Zod 4.6.7, jose 6.2.19 | Runtime validation and token handling |
| Persistence | PostgreSQL, Prisma 7.10.1, adapter-pg | Relational data and migrations |
| Extraction worker | Python 3.12, Pydantic 2.14.4, LangGraph 1.2.25, pypdf 7.3.1, RapidOCR 3.10.0, ONNX Runtime 1.32.0, uv | Offline mock extraction under the API's job leases; dependency releases capped by date in `uv.lock` |
| Virus scanning | ClamAV 1.5.5 (`clamav/clamav:1.5.5_base`, pinned by digest) | Optional Compose overlay; updater and scanner in separate containers |
| Contracts | OpenAPI, JSON Schema validation, shared TypeScript definitions | Versioned interfaces and cross-language compatibility |
| Infrastructure | Docker, Docker Compose, NGINX | Reproducible local runtime and ingress |
| Quality | ESLint, TypeScript, Vitest, Playwright, pytest, Ruff, Pyright | Static, unit, integration and browser checks |
| Workspace | pnpm 12.21.0 | Dependency management and coordinated scripts |

## Repository structure

Selected verified paths (not an exhaustive file inventory):

```text
agentic-profit-intelligence-platform/
├── apps/
│   └── web/                         # Next.js application
│       ├── app/page.tsx             # Synthetic invoice review
│       └── package.json
├── services/
│   ├── api/                         # NestJS / Fastify API
│   │   ├── src/main.ts              # Application entry point
│   │   ├── prisma/schema.prisma     # Relational model
│   │   ├── scripts/                 # Local setup and integration tooling
│   │   └── package.json
│   └── intelligence/                # Independent Python scaffold
│       ├── src/profitguard/mock.py   # Deterministic fixture
│       ├── src/profitguard/ocr_sandbox.py  # Photo and scan reader, in a locked process
│       ├── src/profitguard/rules.py  # Fixed rules that read labelled values
│       └── pyproject.toml
├── packages/
│   ├── contracts/                    # Shared definitions and generation
│   │   └── v1/openapi.json           # Versioned API description
│   └── financial-domain/
│       └── src/                      # Reconciliation and cost comparisons
├── infrastructure/
│   └── docker/                       # Dockerfiles and ingress configuration
├── tests/                            # Workspace-level checks
├── compose.yaml                      # Base demo
├── compose.tenancy.yaml              # Optional persistence and identity overlay
├── compose.scan.yaml                 # Optional ClamAV virus scanning overlay
├── package.json                      # Workspace commands and pinned toolchain
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── playwright.config.ts
├── vitest.config.ts
└── vitest.integration.config.ts
```

## API reference

The authoritative machine-readable contract is [`packages/contracts/v1/openapi.json`](packages/contracts/v1/openapi.json). The local base URL is `http://127.0.0.1:3001/api/v1`. The health endpoint is available in the base demo; tenant operations require the optional overlay and verified identity.

| Method | Path (relative to `/api/v1`) | Purpose | Status |
| --- | --- | --- | --- |
| GET | `/health` | Process liveness | Implemented |
| GET | `/health/ready` | Database readiness: 200 when ready, otherwise 503 | Implemented |
| GET | `/tenants` | List accessible workspaces | Implemented |
| POST | `/tenants` | Create workspace | Implemented |
| POST | `/tenants/{tenantId}/invitations` | Create invitation | Implemented |
| GET | `/tenants/{tenantId}/invitations` | List pending invitations | Implemented |
| POST | `/tenants/{tenantId}/invitations/{invitationId}/revoke` | Cancel a pending invitation | Implemented |
| POST | `/invitations/accept` | Accept invitation | Implemented |
| GET | `/tenants/{tenantId}/members` | List members | Implemented |
| PATCH | `/tenants/{tenantId}/members/{memberId}` | Change membership | Implemented |
| GET | `/tenants/{tenantId}/suppliers` | List suppliers | Implemented |
| GET | `/tenants/{tenantId}/dashboard` | Approved spending by currency, open alerts and latest approvals | Implemented |
| GET | `/tenants/{tenantId}/alerts` | List price alerts | Implemented |
| PATCH | `/tenants/{tenantId}/alerts/{id}` | Acknowledge or dismiss a price alert | Implemented |
| GET | `/tenants/{tenantId}/price-observations` | List approved prices with the last earlier price | Implemented |
| GET | `/tenants/{tenantId}/unit-mappings` | List current pack sizes | Implemented |
| POST | `/tenants/{tenantId}/documents/{id}/distinct` | Mark a possible duplicate as a different invoice | Implemented |
| POST | `/tenants/{tenantId}/unit-mappings` | Add or correct a pack size | Implemented |
| POST | `/tenants/{tenantId}/documents` | Create a manual draft, import a CSV file, or upload a PDF, PNG or JPEG invoice file (202, waits for a virus scan) | Implemented for synthetic local review |
| GET | `/tenants/{tenantId}/exports/invoices` | Download a page of approved invoices | Implemented for local owners and admins |

Authenticated operations use bearer tokens. Read operations with pagination and error responses are defined by OpenAPI. Draft creation and review decisions use an `Idempotency-Key`. Editing requires the expected revision. The versioned OpenAPI document lists the decision and amendment routes. `/health` is liveness only. `/health/ready` also checks the database, so it returns 503 in the base demo, which has none. Neither covers AI dependencies.

Errors use `application/problem+json` with a `traceId`. For a 5xx error, search the API log for that ID: `docker compose logs api`. Each log line is JSON metadata (status, code, method, route, error class and error code) and never includes tokens, request bodies, invoice contents or SQL.

## Getting started

### Prerequisites

- Git and Docker with Docker Compose v2 and a running Linux-container engine.
- Node.js 24.24.0 and pnpm 12.21.0 for native workspace commands and the tenant initializer.
- Sufficient network access for the initial dependency/image downloads. On Windows, use Docker Desktop in Linux-container mode.
- Free local ports 3000 and 3001.

### 1. Clone and run the synthetic demo

```bash
git clone https://github.com/DininduAkalanka/agentic-profit-intelligence-platform.git
cd agentic-profit-intelligence-platform
docker compose up --build --detach --wait
```

| Interface | URL |
| --- | --- |
| Website | <http://127.0.0.1:3000/> |
| Sample invoice (made-up data) | <http://127.0.0.1:3000/demo> |
| Invoice workspace | <http://127.0.0.1:3000/invoices> |
| API liveness | <http://127.0.0.1:3001/api/v1/health> |
| API readiness | <http://127.0.0.1:3001/api/v1/health/ready> |

```bash
docker compose ps
docker compose logs --tail=100 api
docker compose down
```

No live AI provider credentials are needed. The sample is synthetic and read-only.

### 2. Run authenticated workspace operations (optional)

Stop the base stack first if necessary. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm db:local:init
docker compose -f compose.yaml -f compose.tenancy.yaml up --build -d
```

The initializer writes local-only credentials and short-lived synthetic bearer tokens beneath the ignored `.tools/t03-local/` directory. The overlay stores PostgreSQL data in a named volume and applies migrations before starting the API with runtime credentials. The local synthetic identities are `owner@example.test` and `reviewer@example.test`; they are not production accounts.

Example using PowerShell:

```powershell
$api = 'http://127.0.0.1:3001/api/v1'
$token = (Get-Content -Raw .tools/t03-local/owner.token).Trim()
$headers = @{ Authorization = "Bearer $token" }
$body = @{ name = 'Demo workspace'; timezone = 'Asia/Colombo'; currency = 'USD' } | ConvertTo-Json
$workspace = Invoke-RestMethod -Method Post -Uri "$api/tenants" -Headers $headers -ContentType 'application/json' -Body $body
Invoke-RestMethod -Uri "$api/tenants/$($workspace.id)/members" -Headers $headers
```

If tokens expire, run `pnpm db:local:init` again and recreate the API container to load the refreshed verification key:

```bash
pnpm db:local:init
docker compose -f compose.yaml -f compose.tenancy.yaml up -d --force-recreate api
```

To stop while retaining database data:

```bash
docker compose -f compose.yaml -f compose.tenancy.yaml down
```

Do not use `down -v` unless you intend to delete the local persisted database.

### 3. Run the Python fixture independently

```bash
docker build -t agentic-profit-intelligence-python:local services/intelligence
docker run --rm --network none agentic-profit-intelligence-python:local uv run --locked python -m profitguard.mock
```

The fixture returns a synthetic invoice identifier and a null due date. It rejects non-mock or paid/live settings; it is not connected to the web demo.

### Configuration boundaries

| Configuration | Purpose |
| --- | --- |
| `HOST` | API binding address; entry point defaults to loopback |
| `NEXT_TELEMETRY_DISABLED=1` | Disable Next.js telemetry for native development |
| `DATABASE_URL_FILE` | Runtime DB connection supplied via local Compose secret |
| `MIGRATION_DATABASE_URL_FILE` | Separate migration credential file |
| `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_PUBLIC_JWKS_FILE` | Local identity verification configuration |
| `WORKER_TOKEN_FILE` | Secret the extraction worker presents. Unset, the internal job routes answer 404 |
| `SOURCE_STORAGE_DIR` | Absolute path of the private folder for uploaded invoice files. Unset, the API refuses files with 503 |
| `CLAMD_ADDRESS` | ClamAV daemon as `host:port`. Unset, uploaded files wait for a scan and nothing reads them |
| `MODEL_TOKENS_PER_WORKSPACE_DAY` | Model tokens each workspace may reserve per UTC day. Unset or 0, every model call is refused |
| `SOURCE_RETENTION_DAYS` | Days uploaded invoice files are kept, 1 to 3650. Unset, files are never deleted automatically |
| `SCAN_MAX_SIGNATURE_AGE_HOURS` | Oldest virus definitions the API will scan with, 1 to 168 hours. Default 72; older definitions pause scanning |
| `ORT_DISABLE_TELEMETRY=1` | Stops ONNX Runtime from reporting usage to Microsoft. The photo reader also sets it itself |
| `AI_MODE=mock` | Only supported Python fixture mode |
| `ALLOW_LIVE_AI=false`, `ALLOW_PAID_USAGE=false` | Preserve offline mock-only behavior |

Use the initializer rather than creating or publishing credential files manually. Do not commit `.tools/t03-local/`, private keys, database passwords, tokens or real invoices.

## Testing and quality engineering

Run from the repository root with the pinned toolchain:

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
```

For native Next.js commands, disable telemetry (`export NEXT_TELEMETRY_DISABLED=1` in Bash or `$env:NEXT_TELEMETRY_DISABLED='1'` in PowerShell). Stop Compose before browser tests to avoid port conflicts.

```bash
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

### Every browser and device

`pnpm test:browsers` runs the website and app tests against a stack that is already running at `http://127.0.0.1:3000`. It covers installed Chrome and Edge, Firefox, and Safari's engine (WebKit), on desktop and as a Pixel 7, an iPhone 15 and an iPad Pro 11. With `BROWSER_CHECK_TOKEN` set to a synthetic owner token, it also types in, approves and uploads an invoice through the real API and virus scanner, in a new workspace for each run.

```bash
pnpm db:local:init
docker compose -f compose.yaml -f compose.tenancy.yaml -f compose.scan.yaml up --build -d --wait
pnpm exec playwright install firefox webkit
BROWSER_CHECK_TOKEN="$(cat .tools/t03-local/owner.token)" pnpm test:browsers
```

- The synthetic tokens expire after one hour. After `pnpm db:local:init` makes new ones, restart the API so it reads the new signing keys.
- On Windows with Smart App Control on, WebKit is blocked from starting. Run the three WebKit projects in the official Playwright image instead, sharing the ingress container's network so the origin stays `127.0.0.1:3000`:

```bash
docker run --rm --ipc=host --network container:<project>-ingress-1 -e BROWSER_CHECK_TOKEN -v "$PWD:/src:ro" -w /work \
  mcr.microsoft.com/playwright:v1.65.2-noble sh -c 'cp -r /src/tests /src/playwright.browsers.config.ts . &&
  npm i --no-save @playwright/test@1.65.2 && npx playwright test -c playwright.browsers.config.ts --project=safari-webkit --project=iphone-15 --project=ipad-pro-11'
```

For Python checks after building the fixture image:

```bash
docker run --rm --network none agentic-profit-intelligence-python:local uv run --locked ruff check .
docker run --rm --network none agentic-profit-intelligence-python:local uv run --locked pyright
docker run --rm --network none agentic-profit-intelligence-python:local
```

| Existing test surface | Purpose |
| --- | --- |
| Static checks | ESLint, TypeScript, Ruff and strict Pyright |
| Financial and contract tests | Synthetic financial cases, schema and cross-language fixture consistency |
| Backup and restore | A second disposable database must match the first in every row and rule; damaged backups are refused |
| PostgreSQL integration | Disposable cluster, migrations/replay, cross-tenant isolation, permissions, pool reuse, rollback and composite keys |
| Numerical boundaries | Exact threshold behavior including the documented 5.005% case |
| Browser checks | Responsive review page across mobile, tablet and desktop; screenshots in `test-results/` |
| Offline Python checks | Deterministic fixture behavior without runtime network access |

Regenerate versioned contracts after changing their source definitions:

```bash
pnpm contracts:generate
pnpm test
```

### Recommended release quality gates

Before live inference or production deployment, require authorization-negative tests, dependency and secret scanning, migration/backup restore tests, accessibility checks, load and resilience tests, and a versioned AI evaluation dataset. Evaluate field-level extraction accuracy, numeric reconciliation, unsupported-answer handling, source attribution, prompt-injection resistance, tenant isolation, latency and per-document cost. Use regression thresholds established from representative approved data, not invented performance figures. Do not claim passing CI or test coverage without a recorded run.

## Security and responsible AI

### Current local controls

- Local ingress is loopback-bound; internal services are isolated from direct host exposure.
- Runtime images use non-root execution; Compose applies read-only filesystems, capability dropping and no-new-privileges settings.
- Database bootstrap separates migration ownership from restricted application access; both configured roles disallow superuser and RLS bypass privileges.
- Tenant-aware keys protect relational boundaries; membership and invitation operations use verified identity, with membership changes documented as transactionally audited. Removing or demoting an inviter cancels their pending invitations in the same transaction.
- Invitation acceptance is constrained to the verified recipient email; token hashes and expiration are part of the model.
- Python mock mode explicitly rejects live or paid inference settings.
- Uploaded invoice files are checked for their real type, size and risky PDF features, then kept in a volume that only the API user can read. Nothing serves them, and nothing reads them until ClamAV finds them clean.

These controls are local engineering foundations, not a certification or an independently verified production security assessment.

### Required safeguards for live intelligence (proposed)

Treat documents and model outputs as untrusted. Enforce tenant and role checks in the application and database access path, never solely in prompts. Validate structured output against schemas and reconcile all financial values before persistence. Require human authorization for financial state changes; expose only allowlisted tools with scoped credentials. Use encrypted transport/storage, restricted network egress, secret rotation, retention/deletion policies and sanitized logs. Record source lineage and model/configuration versions for material AI outputs. Establish an incident process and an immediate live-inference disable control. Evaluate security against OWASP ASVS and OWASP guidance for LLM applications, and AI risk management against NIST AI RMF as appropriate; these are recommended references, not compliance claims.

Report suspected vulnerabilities privately to repository maintainers rather than publishing credentials or exploit details in public issues. Use synthetic records during development.

## Production readiness

The documented Compose topology is intended for local development, not public customer hosting. Before onboarding real organizations, establish and verify the following architecture and operational controls.

| Area | Recommended production design |
| --- | --- |
| Edge | TLS, controlled ingress, request size/rate limits and abuse protection |
| Identity | Hosted identity with verified claims, key rotation, session revocation and tenant membership policies |
| Runtime | Independently scalable web/API and, when implemented, isolated intelligence workers |
| Data | Managed PostgreSQL with restricted runtime role, encrypted backups, restore drills and reviewed migrations |
| Document storage | Private object storage, tenant scoping, content validation, malware scanning and retention |
| Workflow execution | Durable jobs, leases, idempotency, bounded retries and dead-letter recovery |
| Observability | Structured redacted logs, metrics, traces and correlated audit events |
| Reliability | Separate readiness checks, service objectives, alerting and tested rollback/recovery procedures |
| Delivery | Automated review gates, immutable build artifacts, vulnerability scanning and environment approval |
| AI governance | Provider review, evaluation gates, spend limits, auditability and human escalation |

Suggested operational measurements: extraction quality by field, reconciliation failure rate, review turnaround, false-alert rate, API availability/latency, queue age and inference spend. Establish measurable service objectives and recovery targets with stakeholders before production. No cloud provider or deployment platform is prescribed by the current code review.

## Development roadmap

| Milestone | Scope | Exit criteria |
| --- | --- | --- |
| T01 | Synthetic review and offline intelligence fixture | Reproducible local demo and browser/fixture checks |
| T02 | Financial contracts and domain calculations | Deterministic reconciliation/comparison and contract compatibility |
| T03 | Local identity, tenancy and persistence | Verified workspace operations and tenant integration checks |
| T04 | Manual draft creation and review workflow | Reviewer authorization, exact-revision decisions, replay and amendments |
| Proposed next | Real document intake and extraction | Secure upload, structured extraction, review and approval gates |
| Proposed next | Agentic analysis | Durable orchestration, controlled tools, evaluation and evidence-backed findings |
| Proposed next | Business reporting and deployment | Verified revenue/COGS inputs, reporting, operational readiness and customer validation |

T01–T04 cover the local synthetic application. External release requires separate acceptance. Later sequencing is a suggested engineering roadmap, not a commitment or release schedule.

### Supplier and product names

Each supplier and product name can appear once in a workspace, ignoring case, spacing, full-width forms and invisible characters. A repeat returns 409. The database enforces this so that the duplicate-invoice check sees one supplier record. If an existing local database holds repeated names, its migration stops and leaves the data unchanged. Rename the repeats as the database owner, run `prisma migrate resolve --rolled-back 202612110002_unique_catalog_names`, then deploy again.

### Import invoices from CSV

A reviewer can import invoices with "Import from CSV" on the invoice screen. Start from the downloadable template: the column names must match it, in any order. Rows that share an `invoice_ref` become one draft. Leave unknown values blank. Use dates such as `2026-11-01`, plain amounts such as `1250.50`, and the names of suppliers, products and pack sizes already in the workspace.

A file can hold up to 2 MiB and 2,000 rows. One error rejects the whole file, and the screen lists the rows to correct. A file that was imported before needs a second confirmation. Every imported invoice is a draft that still needs approval. The API reads the file without keeping it and records its SHA-256 in the audit log.

### Upload invoice files

A reviewer can upload a PDF, PNG or JPEG of up to 10 MiB with "Upload an invoice file". **Use test invoices only:** this is a local demo, not a reviewed production deployment.

The API checks that the content matches the declared type. It refuses empty or damaged files, images over 40 million pixels, and PDFs that are encrypted or contain scripts, attachments or forms. It cannot see inside compressed PDF streams or count pages, so this check does not make a file safe to open. The worker counts pages later, in its sandbox. A file that passes is kept privately with a random name, and its SHA-256 goes in the audit log. The upload creates an empty draft and an extraction job. Both wait for a [virus scan](#virus-scanning), so you can type the invoice in meanwhile. Retrying with the same key returns the first upload.

### Virus scanning

Uploaded files are scanned by [ClamAV](https://www.clamav.net/) 1.5.5, pinned by image digest. Start it with the scan overlay:

```bash
docker compose -f compose.yaml -f compose.tenancy.yaml -f compose.scan.yaml up --build -d
```

The first start downloads about 100 MB of virus definitions from ClamAV's servers. The scanner needs about 1 GB of memory. Nothing about your invoices leaves the machine.

- **Two containers:** `clamav-update` downloads definitions and can reach only the internet. `clamav` scans and has no internet, no database and no file store. It reads the definitions read-only. Both run as a non-root user on a read-only filesystem.
- **The API is still the only writer:** it leases one waiting file, streams its bytes to ClamAV and records the verdict. Several API processes share the queue safely.
- **Clean:** the extraction job is queued. **Infected:** the file is blocked for good, its job fails, and the audit log records the signature name. **Scanner error:** retried after a delay; after three attempts the invoice is typed in by hand. Anything other than an exact clean reply counts as an error.
- **Pauses rather than guesses:** if ClamAV is down or its definitions are older than `SCAN_MAX_SIGNATURE_AGE_HOURS`, nothing is scanned and files keep waiting.

The scanner container can open a connection to the API port, because Docker networks are not one-way. It holds no credentials, and every API route needs a login or the worker secret. CI never starts ClamAV, so definitions are not downloaded on every run.

### Extraction jobs

Each upload has a job that reads the file and proposes a draft. A worker talks to the API through internal routes under `/api/v1/internal/jobs`. The public web server refuses these routes, and the API answers 404 unless `WORKER_TOKEN_FILE` is set. The worker never connects to the database.

- **Claim:** the worker leases the next ready job for 120 seconds and renews the lease while it works. Only one worker gets a job. A lease that expires passes the job to the next claim, and the old lease can no longer write.
- **Read:** the worker reads the file only through its current lease and never learns where it is stored.
- **Propose:** the result becomes the next draft revision, which a person must still check and approve. Supplier, product and pack links stay empty for deterministic matching and the reviewer. If someone typed into the draft first, the proposal is dropped and their work stands.
- **Fail:** a temporary failure is retried once after a delay. After two attempts the job stops and the invoice can be typed in.
- **Retry safely:** repeating a result with the same operation ID returns the first outcome.
- **Pay before a model call:** a provider that calls a model must first reserve up to 8,000 tokens through `/reserve`. A document gets at most two calls across all its attempts, and a workspace gets `MODEL_TOKENS_PER_WORKSPACE_DAY` tokens per UTC day. Concurrent reservations cannot together go over the limit. A refusal ends the lease and stops the job as `quota_blocked` before any call; the reviewer is told to type the invoice in. With no limit set, every reservation is refused. Usage is charged as reserved, because actual use may be unknown. The rules reader below calls no model, so it reserves nothing.

The worker runs in Docker Compose. It claims a job and reads the file under the lease, within the time limits below. Then it runs a LangGraph loop of at most two provider calls within 60 seconds: one answer and one repair. The repair hint names only the wrong fields, never their values. The provider is the [fixed rules](#proposing-values-from-clear-labels) below; no language model is called. The worker refuses live or paid AI settings and LangSmith tracing, and it never logs its secret or lease tokens.

#### Reading PDF text

The worker reads the text already inside a PDF with [pypdf](https://pypi.org/project/pypdf/) 7.3.1. Each line gets a page and line ID, such as `p1-l3`, so a proposed value can show where it came from. Pages that are only pictures are [read like photos](#reading-photos-and-scans).

A PDF is hostile input, so it is parsed in a separate process that locks itself before it sees the file:

- **No way out:** a Linux seccomp filter allows only computing and the two pipes to the worker. The process cannot open files, use the network or start programs, so it cannot read the worker's secret. If the filter is not active, nothing is parsed.
- **Limits:** 10 pages, 200,000 characters, 2,000 lines, 512 MB of memory, 15 seconds of CPU and 20 seconds in all. A file over a limit goes to manual entry; text is never cut short silently.
- **Not trusted:** the worker checks the parser's answer again and removes invisible characters. Logs hold line counts, never text.

#### Reading photos and scans

The worker reads PNG and JPEG files with [RapidOCR](https://github.com/RapidAI/RapidOCR) 3.10.0, which runs PaddleOCR models with ONNX Runtime. The models are inside the package, so nothing is downloaded while it runs and no picture leaves the machine. Text on one printed row becomes one numbered line, and sideways, upside-down and slightly tilted pages are turned first.

A PDF page counts as a scan when it shows one large picture and has almost no text, such as a scanner's stamp. The same reader takes that picture out of the PDF, inside the lock. Other pages keep their exact text. A page made of several large pictures goes to manual entry, because a cut through a row could change a figure.

- **Same lock as a PDF:** the filter covers every thread of the process, including the helper threads of the models.
- **Limits:** 40 million pixels, 3 GB of reserved memory (about 750 MB in use), 90 seconds of CPU and 45 seconds in all. A scanned PDF may take 240 seconds of CPU and 120 seconds in all. The worker container is capped at 1.5 GB.
- **No usage reporting:** ONNX Runtime sends usage data to Microsoft [by default](https://github.com/microsoft/onnxruntime/blob/v1.32.0/docs/Privacy.md). The reader turns this off, a test checks it, and neither the sandbox nor the worker's network can reach the internet.
- **Look-alike characters:** I, l and 1 look the same in many fonts. An invoice number from a picture that contains them in a doubtful place stays empty.

#### Proposing values from clear labels

Fixed rules fill in the invoice number, date, currency and total when the file states them next to a clear English label, such as `Invoice No: INV-2041`. They are the baseline that any later model has to beat.

- **No guessing:** a value stays empty when the file gives two different answers, a date like 03/04/2026 that could be March or April, or a bare `$`. Only USD and LKR are recognised, by their codes.
- **Item lines, only when they add up:** a line such as `Rice  5  kg  12.50` gives a quantity, a unit (g, kg, mL, L or each) and an amount. Lines are proposed only when every one reads cleanly and together they equal the stated total or sub-total to the cent. A discount, fee or delivery line with an amount, an unknown unit or a picture leaves all lines empty for the reviewer. Products and tax are never filled in.
- **Evidence:** each value names one line of the file. The worker copies the words from that line itself, and refuses a line that does not exist. The API refuses a result with a value that has no line, or a line that has no value.
- **Review:** the invoice page lists the quoted lines under "Values read from this file". When a person changes a value, its line disappears from the list.

The rules do not read supplier names, products, taxes or fees. They have been tested on synthetic invoices only, so there is no accuracy figure for real ones.

**A job runs only after its file is scanned clean.** Without the scan overlay, no job runs.

Files cannot be deleted yet. If the API stops between storing a file and recording it, the file stays on disk with no record, and nothing reads it.

### Pack sizes

A reviewer can record how much one pack of a supplier's product holds, such as a 10 kg bag, and where that size is stated. Open "Suppliers and products", add the pack size, then choose it as the unit on an invoice line. Sizes are never edited: saving the same pack name with another amount adds a version. Approved invoices keep the version they used.

### Possible duplicates

A draft that has the same supplier, invoice number, currency and total as an approved invoice is a possible duplicate. Letter case is ignored in the number; leading zeros and punctuation are not. The screen shows both invoices, and the draft cannot be approved until a reviewer rejects it or marks it as different with a reason. Nothing is deleted.

A decision covers the exact draft revision and the exact approval it was compared with. If either changes, the reviewer is asked again.

### Price history

Open "Price history" on the invoice screen to see what each approved purchase cost per unit. Every member can read it. Each price is compared with the last purchase on an earlier date that has the same supplier, product, currency and tax treatment. Purchases on the same date are not compared with each other.

An increase of 5% or more is highlighted. The extra cost is an estimate: the price difference times the quantity bought. Prices are calculated from the approved invoices on every read, so a backdated invoice or an amendment updates the later comparisons. The list starts with the newest invoice date.

### Overview

The invoice screen opens with an overview: spending by currency, open price alerts, invoices waiting for review and the latest approvals. It can be limited to a supplier and invoice dates. Spending is the total stated on the approved invoices in effect. Currencies are never added together, and it is not profit. The count of invoices waiting for review covers every supplier and date, and viewers do not see it. If the figures cannot be refreshed, the screen says that they may be out of date.

### Price alerts

A purchase that costs at least 5% more per unit than the last earlier one raises a price alert. Every member can read the alerts. A reviewer can acknowledge one, when the increase is real, or dismiss it, when it needs no attention. Both need a reason, and the reason can be replaced later. Alerts are calculated from the approved invoices, so an amendment removes an alert that no longer applies. A decision covers the two exact prices it was made about: if either changes, the alert opens again.

### Export approved invoices

With a local owner or admin session, request `GET /api/v1/tenants/{tenantId}/exports/invoices`. The response is a UTF-8 CSV attachment with one row per effective approval and a fixed header. It preserves the stated total and currency from the approved invoice. An open or rejected amendment leaves the earlier approval in the export. Each authorized page issues an audit event.

Use `limit` from 1 to 100 (default 100). When `X-Next-Cursor` is present, pass it as `after` on the next request. Each page reflects approvals current at the time of that request. Text fields are quoted, and spreadsheet formula prefixes are neutralized. Import identifier columns as text when a spreadsheet must display leading zeroes exactly.

### Compare readers on synthetic invoices

`pnpm ai:eval` reads 10 made-up invoices and compares the answers with known values. It reports how many header fields (invoice number, date, currency and total) and item lines were right, wrong or left blank. A wrong value counts separately from a blank, because a confident wrong number costs an owner more.

```bash
pnpm ai:eval --provider rules                       # the rules reader, with no network at all
pnpm ai:eval --provider groq --key <key file>       # a live model, only for this comparison
```

The rules reader got 39 of 40 header fields right and none wrong, and 12 of 17 item lines right and none wrong. It left lines empty where no total was printed, where two totals disagreed, and where the total was labelled "Amount due", which it does not read.

The live run is the only place a model is called; the worker in Docker Compose still refuses live settings. It uses Groq's `openai/gpt-oss-20b` (default) or `openai/gpt-oss-120b` with strict structured output, at `api.groq.com` only, with no proxy or redirect. It sends the numbered text lines without lines that look like bank, card, email or phone details, never the file. A run makes at most 2 calls per invoice and 2,000 output tokens per call, and stops at the first rate limit or rejected key. The key stays in its file, mounted read-only, and is never printed. Reports are saved in `.tools/ai-eval/`.

Use a free Groq account without a payment card, with Zero Data Retention switched on. The comparison uses synthetic invoices only; real invoices need a separate approval.

### Back up and restore

The commands save the local tenant stack's database and uploaded invoice files. The database must be running, and people can keep working.

```bash
pnpm db:local:init                                          # creates the backup key once
pnpm backup create                                          # saves into .tools/backups/<backup ID>
pnpm backup restore <backup folder> --project <new name>    # fills a new, separate copy
pnpm backup drill                                           # backs up, restores into a temporary copy, checks it, removes the copy
```

Use `--project` with `create` or `drill` for a stack that does not have the default name, and `--output` for another folder.

- **Encrypted:** each part is encrypted with AES-256-GCM before it reaches the disk. A part that was changed, cut short or taken from another backup is refused before any of it is used.
- **Never over existing data:** a restore stops if the project name already has a container, volume or network. There is no option to overwrite.
- **Checked:** a restore compares every table, tenant policy, permission, function and constraint with the backup, and the SHA-256 of every invoice file. It then confirms that each workspace owner, for up to 50 workspaces, sees only their own invoices.

Keep the key, `.tools/t03-local/backup-key`, in a safe place **away from the backups**. Without it a backup cannot be read, and anyone who has both can read everything. Copy backups to another machine as well, because a backup on the same disk is lost with it.

Nothing runs on a schedule and old backups are not deleted. A restored copy uses the credentials in `.tools/t03-local`, not those from the time of the backup. On one development laptop, a drill with 98 rows and 10 files took about 31 seconds. That is a measurement of a small synthetic data set, not a recovery target.

### Delete a workspace

Deleting a workspace has two steps. Its owner asks in the app, and an operator removes the data later.

1. **The owner asks:** `POST /api/v1/tenants/{tenantId}/deletion` with `{"confirmName": "<exact workspace name>"}`. Only an owner can ask, and the name must match. The workspace locks for every member at once: its pages answer 404, it leaves the workspace list, its open invitations stop working, and no waiting invoice file is read any more. The request is recorded in the audit log.
2. **The operator removes it:**

```bash
pnpm workspace:delete list                     # requests waiting, oldest first
pnpm workspace:delete run <workspace id>       # removes its uploaded files, then every row, in one transaction
```

Use `--project` for a stack that does not have the default name. The command refuses a workspace nobody asked to delete, or one already removed, and it never touches other workspaces. If it stops halfway, run it again.

Afterwards only a record remains: when deletion was asked for and done, and how many rows and files were removed. It holds no names and no invoice content, and the app cannot read it. **Backups made earlier still hold the workspace** until those backups are deleted. Old invoice files can also be [deleted after a set time](#delete-old-invoice-files).

### Delete old invoice files

Set `SOURCE_RETENTION_DAYS` and the API deletes uploaded invoice files older than that many days. It checks at start-up and then every hour. The planning documents propose 90 days for pilot files. The period is set by the operator after legal and customer review; when it is unset, no file is deleted.

- **What goes:** only the file itself. A file that is waiting to be read or being read waits for the next check.
- **What stays:** the document, every value typed in or approved, price history, and the file's type, size and checksum. The reviewer sees that the file was deleted after the retention period.
- **Afterwards:** the file is never scanned or read again. A job still waiting for a virus scan ends, and the invoice can be typed in. Each deletion is recorded in the audit log, without the file name.
- **Safe order:** the file is deleted first and recorded after. If the API stops in between, the next check finishes the job. It never records a file as gone while it is still stored.

Backups made before a deletion still hold the file until those backups are deleted.

### Measure speed

```bash
pnpm db:local:init
pnpm loadtest            # about 6 minutes; needs Docker and the Playwright Chromium installation
```

The command starts its own throwaway copy of the stack under a random name and removes it at the end. It has no address option, so it cannot load any other system. It fills 5 synthetic workspaces with 2,000 approved invoices each (5 lines per invoice), then runs 5, 20 and 50 users for 30 seconds each. Every user waits 0.5 to 1.5 seconds between requests: 25% invoice list, 25% invoice, 20% dashboard, 10% price history, 10% price alerts and 10% saving a draft. It then queues 10 and 50 one-page PDF files and 10 photos for the worker. To keep the test offline, the virus scanner is left out and its verdict is written directly; scan time is not measured. Each run writes a full report, with the machine and the data size, to `.tools/load/`. Options such as `--users 5,20` and `--seconds 60` change the workload.

First results, from two runs on one laptop (Intel Core i5-1155G7, 8 threads, 12 GB, Docker Desktop on Windows) on 17 December 2026. The second run started with the machine 17% busy; during the first, other programs were running. Ranges cover both runs. No request failed in either run.

| Users | Requests per second | Invoice and list p95 | Dashboard p95 | Price history and alerts p95 | Saving p95 |
| --- | --- | --- | --- | --- | --- |
| 5 | 4 | 53–97 ms | 465–491 ms | 409–647 ms | 93–230 ms |
| 20 | 15–16 | 188–267 ms | 699–743 ms | 513–800 ms | 293–395 ms |
| 50 | 26–28 | 1.1–1.2 s | 1.7–1.8 s | 1.6–1.7 s | 1.3–1.4 s |

| Queued for one worker | All ready after | Per file |
| --- | --- | --- |
| 10 PDF files | 12.6–15.2 s | about 1 s |
| 50 PDF files | 39–63 s | about 1 s |
| 10 photos | 64–98 s | 6–10 s |

What the first results showed:

- **5 users:** the invoice, list, saving and dashboard met the proposed targets in docs/18 (300 ms, and 700 ms for the dashboard). Price history and alerts took up to 647 ms.
- **20 and 50 users:** the database was the limit. One query, the price timeline behind the dashboard, price history and alerts, used 91% of database time, because each request recomputed every price comparison over all 10,000 invoice lines.

**Reusing price pages (18 December 2026).** Prices are still computed from the approved invoices, but a computed page is now reused while nothing it reads has changed. Each workspace has a random marker in `price_versions`. Database triggers replace it in the same transaction as any change to an approved invoice, an invoice line, an alert decision, a supplier or a product. The API reads the marker first and reuses a page only under the same marker, so a reused page is never older than the data. Pages are private to one API process, one workspace and one set of filters, expire after 5 minutes and are capped at 200. Deciding an alert always recomputes. The application can read the marker but not write it.

Same laptop and workload, one run, with the machine 13% busy before it started. No request failed.

| Users | Requests per second | Invoice and list p95 | Dashboard p95 | Price history and alerts p95 | Saving p95 | Database CPU |
| --- | --- | --- | --- | --- | --- | --- |
| 5 | 4.4 | 26–45 ms | 97 ms | 87–102 ms | 53 ms | 19% |
| 20 | 18 | 21–27 ms | 28 ms | 16–17 ms | 51 ms | 20% |
| 50 | 45 | 86–88 ms | 118 ms | 51–95 ms | 168 ms | 61% |

Every target in docs/18 is now met at 50 users. This workload saves drafts but approves nothing during the run, so almost every price page is reused. In real use the first read after each approval or alert decision recomputes the page, which takes about 100 ms of database time for 10,000 lines.

About the invoice queue:

- **The queue is first come, first served, with one worker.** A single invoice is ready within seconds, but the 50th PDF or the 10th photo waits for those ahead of it. The worker reads one file at a time on purpose, to stay within its memory limit.
- An idle worker now checks for work every 2 to 3 seconds. Before this change it slowed down to one check every 30 to 45 seconds, so the first invoice after a quiet spell could wait that long.

These are measurements of one laptop with synthetic data, not promises for a hosted service.

### Scan for known vulnerabilities and secrets

```bash
pnpm scan                          # about 20 minutes; needs Docker
pnpm scan --only source,api        # some targets only
```

The command builds every image of the stack (API, web, migrate, ingress, database and worker) and scans each one, plus the source tree, with Trivy 0.76.2 pinned by digest. The source scan covers the pnpm and uv lock files, secrets, and Docker and Compose settings. CI runs the same command on every push and pull request, in the **Security scan** job.

It fails on:

- a high or critical finding in a package that has a fixed version,
- any detected secret, whatever its severity (the report names the rule and the line, never the value),
- a failed high or critical configuration check.

High or critical findings without a fixed version are listed but do not fail the scan, because there is nothing to apply yet. Full reports are written to `.tools/scans/latest`.

Results on 18 December 2026, after this change:

| Target | Blocking | High without a fix | Medium | Low |
| --- | ---: | ---: | ---: | ---: |
| Source tree | 0 | 0 | 0 | 0 |
| API, web, migrate (each) | 0 | 0 | 27 | 12 |
| Ingress | 0 | 0 | 9 | 0 |
| Database | 0 | 0 | 0 | 0 |
| Worker | 0 | 49 | 73 | 69 |

Before the change the same policy found 3 to 11 blocking findings in each of the five images scanned (API, web, ingress, database and worker). They included the two OpenSSL findings open since T01, which now have fixes. Node.js bundles its own copy of OpenSSL, which an image scan does not see, so Node moved from 24.23.0 (OpenSSL 3.5.9) to the 24.24.0 security release (OpenSSL 3.5.10). The web and API base image moved to the newest distroless digest. Alpine and Debian packages take their published fixes during the build. The worker image no longer contains Node, which only the Python checks need. The 49 worker findings without a fix are in Debian base packages (util-linux, ncurses, SQLite, systemd libraries, Perl, dpkg). The worker opens no port, and they stay on the watch list until Debian publishes fixes.

### Verify manual invoice review

Open `/invoices` on the local tenant stack and connect with a synthetic session. Select a workspace, add a supplier and product, then enter an invoice and save its revision. A reviewer can approve or reject it with a reason. An amendment keeps the previous approval effective until its replacement is approved. If the amendment is rejected, the screen keeps showing the approved invoice. Invoices are listed newest first. An expired session can be renewed on the page without losing unsaved changes.

To verify manual review in Chromium, run `pnpm build`, then `node services/api/scripts/test-db.mjs --browser` from the repository root with the pinned Node version, local Docker, and the Playwright Chromium installation. The harness creates a temporary PostgreSQL database and a short-lived synthetic user. It serves the built web app and API on one loopback port and removes its database container on exit. For offline verification, set `PROFITGUARD_TEST_DB_IMAGE_ID` to the full SHA-256 ID of a previously built project database image. The packaged Compose ingress has a separate smoke check.

## Contributing

Contributions should preserve deterministic financial behavior, tenant isolation and versioned interfaces. Keep changes small and reviewable, document business-rule changes, and add regression tests before altering calculation or authorization semantics. Generate and check contracts after changing wire definitions; review database migrations and negative authorization cases. Use synthetic fixtures only, keep credentials out of commits and run the relevant checks before requesting review.

For significant changes, record context, decision, alternatives and consequences in an architecture decision record (ADR). Consider adding dedicated `CONTRIBUTING.md`, `SECURITY.md`, a threat model, API documentation and deployment runbooks as the project matures.

## License

A root license was not present in the reviewed public root listing. Public repository visibility does not establish an open-source license. Consult the maintainers for reuse permissions until a license is explicitly selected and committed.

---

**Source of truth:** [Repository](https://github.com/DininduAkalanka/agentic-profit-intelligence-platform) · [Workspace manifest](package.json) · [Base Compose](compose.yaml) · [Tenancy overlay](compose.tenancy.yaml) · [Scan overlay](compose.scan.yaml) · [API contract](packages/contracts/v1/openapi.json) · [Data model](services/api/prisma/schema.prisma) · [Financial domain](packages/financial-domain/src/index.ts) · [Python manifest](services/intelligence/pyproject.toml).
