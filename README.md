# OmniChannel Commerce Hub — Multichannel Ecommerce Management Platform

# currently i am working on this repository

An enterprise-grade, multi-tenant **Multichannel Ecommerce Management Platform** built to unify **Shopify**, **eBay**, and **Custom REST Storefronts** under a single **Master Catalog**. It centralizes product publishing, variant mapping, real-time inventory allocation, differential CSV bulk updates, order & inventory lifecycle management, background synchronization, and Profit & Loss analytics.

---

## Table of Contents

1. [What This Project Does](#what-this-project-does)
2. [Monorepo Structure](#monorepo-structure)
3. [Technology Stack](#technology-stack)
4. [System Architecture & How the Platform Works](#system-architecture--how-the-platform-works)
5. [Core Modules & Workflows](#core-modules--workflows)
6. [Channel Integrations (Shopify, eBay, Custom REST)](#channel-integrations-shopify-ebay-custom-rest)
7. [API Endpoints Reference](#api-endpoints-reference)
8. [Frontend Pages & Navigation](#frontend-pages--navigation)
9. [Environment Configuration](#environment-configuration)
10. [Local Setup & Running](#local-setup--running)
11. [Testing](#testing)
12. [Known Scope & Operational Notes](#known-scope--operational-notes)

---

## What This Project Does

Selling the same inventory across Shopify, eBay, and custom web stores introduces constant operational problems: overselling out-of-stock SKUs, mismatched prices, stale product titles/descriptions, deleted listings reappearing during syncs, and blind spreadsheet edits.

**OmniChannel Commerce Hub** solves this by placing a **Canonical Master Catalog** in the center:

- **One Source of Truth**: Every product (`CanonicalProduct`), SKU variant (`ProductVariant`), and stock ledger (`InventoryItem`) lives in your tenant-isolated Master Catalog.
- **Explicit Cross-Channel Mapping (`ProductMapping`)**: Each Master SKU maps 1:1 to store-specific listings (`ChannelProduct`) on Shopify, eBay, or Custom REST stores, with per-channel pricing markups (`(Retail + Shipping) × (1 + Markup%)`).
- **Real-Time & Scheduled Bidirectional Sync**: Changes pushed from the platform update connected storefronts immediately or via channel actions (`Sync Catalog`, `Sync Stock`, `Sync Price`), while a 30-second background scheduler reconciles live listings and webhooks ingest Shopify events in real time.
- **Compare-Before-Apply CSV Engine**: Bulk-edit products offline, inspect exact `OLD → NEW` diffs per SKU, permanently update Master Products, and automatically push changes to mapped stores.
- **Order-Driven Inventory Accounting**: Incoming orders reserve stock, fulfillments deduct tracked inventory, cancellations restock cleanly, and financial transactions power SKU-level P&L reporting.

---

## Monorepo Structure

```text
multichannel-platform/
├── apps/
│   └── web/                  # Next.js 14 App Router dashboard, Tailwind CSS, TanStack Query, Zustand, Recharts
├── services/
│   ├── api/                  # Express.js REST API, Mongoose models, OAuth/Webhooks, SyncSchedulerService
│   └── worker/               # BullMQ worker bootstrap (catalog-import, product/price/inventory/order queues)
├── packages/
│   └── shared/               # Shared TypeScript interfaces, DTOs, Zod schemas, and domain enums
├── infrastructure/
│   └── docker/               # Container & deployment configurations
├── docs/                     # ARCHITECTURE.md, DATABASE.md, INTEGRATIONS.md, IMPLEMENTATION_PLAN.md, PROGRESS.md
├── tests/                    # Vitest + Supertest integration & mocked unit test suites
├── .env.example              # Reference environment template
└── package.json              # npm workspaces scripts (dev, build, test, lint)
```

---

## Technology Stack

| Layer | Technologies |
|---|---|
| **Frontend (`apps/web`)** | Next.js 14 (App Router), React 18, TypeScript, Tailwind CSS, TanStack React Query, Zustand, Axios, React Hook Form, Zod, Recharts, Lucide Icons |
| **Backend API (`services/api`)** | Node.js (>=20), Express 4, TypeScript, Mongoose 8 (MongoDB), JWT (Access + Refresh tokens), `bcryptjs`, AES Credential Encryption, `csv-parse`, `csv-stringify`, Helmet, Winston |
| **Shared (`packages/shared`)** | Shared Enums (`ChannelType`, `MappingStatus`, `SyncStatus`, `ChannelProductStatus`, `UserRole`, `InventoryChangeType`, etc.), Types & Zod Validation Schemas |
| **Worker / Queue (`services/worker`)** | BullMQ, IORedis, Redis |
| **Testing** | Vitest, Supertest |

---

## System Architecture & How the Platform Works

```text
                       ┌──────────────────────────────────────┐
                       │      Next.js Dashboard (apps/web)    │
                       │  /products /inventory /csv /channels │
                       │  /orders /pnl /mappings /sync-jobs   │
                       └──────────────────┬───────────────────┘
                                          │ REST + Bearer JWT (Axios)
                                          ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│                     Express API Service (services/api)                          │
│  ┌────────────────┐  ┌──────────────────┐  ┌─────────────────┐  ┌────────────┐  │
│  │ Auth, Tenant   │  │ Domain Modules   │  │ SyncScheduler   │  │ Webhooks   │  │
│  │ & RBAC Guard   │  │ Products / CSV / │  │ (30s poll loop) │  │ HMAC/eBay  │  │
│  │ (orgId scoped) │  │ Inventory / PnL  │  │                 │  │ challenge  │  │
│  └────────────────┘  └────────┬─────────┘  └────────┬────────┘  └─────┬──────┘  │
└───────────────────────────────┼─────────────────────┼─────────────────┼─────────┘
                                │                     │                 │
         ┌──────────────────────▼─────────────────────▼─────────────────▼───┐
         │                    MongoDB (Tenant-Isolated Data)                │
         │  CanonicalProduct ─▶ ProductVariant ─▶ InventoryItem (+Ledger)   │
         │          └─────────────── ProductMapping ───────────────┐        │
         │                                                         ▼        │
         │  ChannelConnection ────────────────────────────▶ ChannelProduct  │
         │  Order / OrderLine / Fulfillment / FinancialTransaction          │
         │  CsvImportJob / SyncJob / WebhookEvent / Notification / AuditLog │
         └──────────────────┬──────────────────────┬───────────────────────┘
                            │                      │
               ┌────────────▼───────────┐ ┌────────▼────────────────┐
               │   Shopify Admin API    │ │  eBay REST + Trading    │
               │ (2024-01 REST + HMAC)  │ │  API (OAuth + XML/REST) │
               └────────────────────────┘ └─────────────────────────┘
```

### Multi-Tenancy, Auth & Security
- **JWT Authentication + Refresh Flow**: `/api/v1/auth` issues signed access & refresh JWTs. The frontend Axios client ([api.ts](file:///c:/Users/acer/Desktop/nr/multichannel-platform/apps/web/src/lib/api.ts)) refreshes tokens automatically on `401` and enforces a 7-day sliding inactivity timeout.
- **Strict Tenant Isolation**: `enforceTenantIsolation` attaches `req.tenantId` from the authenticated user's organization (`Organization` / `Membership`), scoping all queries and aggregations strictly to that tenant.
- **RBAC**: Role checks support `OWNER`, `ADMIN`, `MANAGER`, `MEMBER`, and `VIEWER`. Admin actions (e.g., team role updates, org settings) are guarded via `requireRole`.
- **Credential & Endpoint Protection**: Channel access tokens, refresh tokens, and secrets are encrypted at rest before saving to MongoDB (`encryptSecret` / `decryptSecret`) and redacted (`redactSecrets`) in API responses. Custom store URLs pass SSRF validation (`validateSafeUrl`).

---

## Core Modules & Workflows

### 1. Canonical Master Catalog (`/products`, `/products/new`)
- Stores master products (`CanonicalProduct`) with variants (`ProductVariant`), images, cost price, retail price, shipping charge, brand, category, and tags.
- **Summary Cards & Filters**: Real-time breakdown across `All Products`, `Shopify`, `eBay`, `Custom Website`, and `0-Mapped Products` (plus `Missing Channels` indicator when products are mapped to some connected stores but not others).
- **Channel Publishing (`/api/v1/products/:id/publish` & `/bulk-publish`)**: Computes store-specific retail price using:
  $$\text{Store Price} = (\text{Base Retail Price} + \text{Shipping Charge}) \times \left(1 + \frac{\text{Markup \%}}{100}\right)$$
  (Defaults: `15%` eBay, `5%` Shopify, `10%` Custom Store; minimum floor `0.99` on eBay, `0.01` elsewhere.)
- **Deletion & Anti-Resurrection**: Deleting an eBay product from platform & store calls `EbayService.deleteInventoryItem` (ending the Trading listing + withdrawing/deleting REST offer + deleting inventory item) and marks the `ChannelProduct` as an `ENDED` tombstone instead of removing it outright. All eBay ingestion/import paths check `ENDED` tombstones so deleted listings are never resurrected on future syncs.

### 2. Mappings & Unmapped Recovery (`/mappings`, `/unmapped-products`)
- Manages `ProductMapping` links between `ProductVariant` and `ChannelProduct`.
- Supports unmapping single channels or all channels, remapping unmapped listings (`/mappings/:id/remap`), permanent deletion, and SKU/title-based mapping suggestions (`/mappings/suggestions`).

### 3. Inventory & Multi-Channel Sync Ledger (`/inventory`)
- Tracks per-variant warehouse stock using the formula:
  $$\text{availableToAllocate} = \max(0,\; \text{trackedStock} - \text{reservedStock} - \text{safetyStock})$$
- **Dirty Tracking (`isDataChanged` / `SyncStatus.OUT_OF_SYNC`)**: Surfaces which SKUs need channel synchronization.
- **Adjust & Channel-Specific Push**:
  - `POST /api/v1/inventory/:variantId/adjust`: Updates tracked stock, safety stock, pricing, shipping, and status, writes an immutable `InventoryMovement` entry, and propagates immediately to active mapped channels.
  - `POST /api/v1/inventory/:variantId/sync-channels`: Allows pushing custom per-store stock and markup pricing. Enforces an asymmetric warehouse rule: if a store is allocated *more* stock than warehouse `trackedStock`, platform stock expands to match; otherwise platform warehouse stock stays protected.

### 4. CSV Differential Import & Export Engine (`/csv`)
1. **Upload & Auto-Detect**: Parses CSV (`csv-parse/sync`), auto-maps flexible column headers (`SKU`, `Title`, `Price`, `Stock`/`Quantity`, `ShippingCharge`, `Brand`, `Category`, `Description`, `Images`, `Tags`), detects duplicate SKUs in the file, and warns when re-uploading a previously imported filename.
2. **Differential Comparison (`POST /api/v1/csv/preview` & `/inspect`)**: Compares every row against existing `ProductVariant` + `CanonicalProduct` + `InventoryItem` records by SKU/MasterSKU and labels rows `BOTH_CHANGED`, `PRICE_CHANGED`, `STOCK_CHANGED`, `NEW_PRODUCT`, or `UNCHANGED`. Supports European/US currency formatting (`€ 3,98`, `1.234,56`, `$15.00`) and preserves existing prices/stock when cells are blank.
3. **Inline Row Editing**: Edit SKU, title, price, stock, brand, category, description, or images in a modal before committing; diffs recalculate live.
4. **Apply Updates (`POST /api/v1/csv/import`)**:
   - Captures baseline values before mutation, permanently updates `CanonicalProduct`, `ProductVariant`, and `InventoryItem`, and writes `InventoryMovement` / `ProductCostHistory` logs.
   - Auto-links matching active `ChannelProduct` records by SKU (excluding `ENDED` tombstones).
   - Pushes updated stock, markup-adjusted prices, and catalog metadata to active mapped Shopify, eBay, and Custom Store listings (`syncUpdatedVariantToChannels`), clearing `isDataChanged` only once all active mapped stores reach `SYNCED`.
5. **Formula-Safe Export (`GET /api/v1/csv/export`)**: Exports catalog + inventory fields while escaping spreadsheet formula triggers (`=`, `+`, `-`, `@`).

### 5. Background Synchronization & Manual Channel Controls (`/channels`, `/sync-jobs`)
- **Manual Store Actions (`/channels`)**:
  - **Import All to Master Catalog (`POST /api/v1/sync/import-to-canonical`)**: Pulls store listings into `ChannelProduct`, `CanonicalProduct`, `ProductVariant`, `InventoryItem`, and `ProductMapping`.
  - **Sync Catalog (`CATALOG_IMPORT`)**: Pushes Master Catalog metadata changes (`title`, `description`, `brand`, `category`, `tags`, `images`) to connected stores and refreshes listings.
  - **Sync Stock (`INVENTORY_SYNC`)**: Pushes `availableToAllocate` stock levels to Shopify, eBay, and Custom Stores.
  - **Sync Price (`PRICE_SYNC`)**: Pushes markup-adjusted prices to Shopify, eBay (price-only revision so stock is never clobbered), and Custom Stores.
- **30-Second Background Poller (`SyncSchedulerService`)**: Runs periodically (`SYNC_POLL_INTERVAL_MS`, default `30000` ms) while respecting `isDataChanged` / `OUT_OF_SYNC` flags so pending Master Catalog updates are never overwritten by stale store polling data.

### 6. Orders & Financial / P&L Analytics (`/orders`, `/pnl`, `/dashboard`)
- **Order Lifecycle**: Shopify order webhooks (`orders/create`, `orders/paid`) create `Order` + `OrderLine` documents and increment `reservedStock`. Fulfilling (`POST /api/v1/orders/:id/fulfill`) deducts `trackedStock` and releases `reservedStock`; cancelling (`POST /api/v1/orders/:id/cancel`) releases `reservedStock` (or restocks `trackedStock` if already fulfilled) inside a MongoDB transaction.
- **P&L Reporting (`/api/v1/pnl/summary`, `/api/v1/pnl/products`)**: Computes Total Revenue, Refunds, Net Revenue, historical unit-cost COGS, Marketplace/Payment/Shipping fees (`FinancialTransaction`), Gross Profit/Margin, Net Contribution/Margin, and SKU-level profitability.

---

## Channel Integrations (Shopify, eBay, Custom REST)

| Feature | Shopify | eBay | Custom REST |
|---|---|---|---|
| **Authentication** | OAuth 2.0 (permanent offline token) or Admin API Token | OAuth 2.0 (Auth Code / Refresh Token auto-renewal every 2h) | Base URL + Secret (SSRF-validated) |
| **Catalog Discovery** | Admin REST `/products.json` with cursor pagination (`Link` header) | REST `/sell/inventory/v1` + Trading API `GetMyeBaySelling` | Platform `ChannelProduct` store records |
| **Listing Publish** | `POST /products.json` + initial inventory level set | REST Inventory Item + Offer + Publish (auto merchant location, business policies, Taxonomy category & required aspects, `Error 25002` qty-1 fallback) | Direct `ChannelProduct` + `ProductMapping` sync record |
| **Stock / Price / Catalog Update** | `/inventory_levels/set.json`, `PUT /variants/:id.json`, `PUT /products/:id.json` | Trading API `ReviseInventoryStatus` & `ReviseFixedPriceItem`/`ReviseItem` + REST fallback | Local `ChannelProduct` state updates |
| **Listing End / Delete** | `DELETE /products/:id.json` | Trading `EndItem` + Offer withdraw/delete + REST inventory item delete + `ENDED` tombstone | Unmap + cleanup |
| **Webhooks** | HMAC-verified (`orders/create`, `orders/paid`, `inventory_levels/update`, `products/create`, `products/update`) | Challenge verification (`GET /webhooks/ebay/:connectionId`) + item notifications | HMAC-SHA256 verified event capture |

---

## API Endpoints Reference

All API routes are mounted under `/api/v1` (plus `/health` and `/api/v1/health`):

| Prefix | Controller | Key Responsibilities |
|---|---|---|
| `/api/v1/auth` | `AuthController` | Register, login, refresh token, current user profile (`/me`) |
| `/api/v1/dashboard` | `DashboardController` | Cross-channel KPI aggregations & metrics |
| `/api/v1/channels` | `ChannelsController` | Connect/disconnect stores, OAuth URLs & callbacks (Shopify/eBay), connection health tests |
| `/api/v1/products` | `ProductsController` | Master catalog CRUD, summary counts, 0-mapped modal, publish/bulk-publish, unmap & cascade delete |
| `/api/v1/mappings` | `MappingsController` | View mappings, remap, unmap, permanent delete, SKU mapping suggestions |
| `/api/v1/inventory` | `InventoryController` | Stock ledger list, manual stock/price adjust, per-channel stock/markup push, movement audit log |
| `/api/v1/csv` | `CsvController` | `/preview`, `/inspect`, `/import`, `/jobs`, `/export` |
| `/api/v1/sync` | `SyncController` | Trigger sync jobs (`CATALOG_IMPORT`, `INVENTORY_SYNC`, `PRICE_SYNC`, `RECONCILIATION`), `/import-to-canonical`, `/reconcile-ebay`, `/jobs`, `/jobs/:id` |
| `/api/v1/orders` | `OrdersController` | List orders, order detail (lines/fulfillments/transactions), fulfill, transactional cancel |
| `/api/v1/pnl` | `PnLController` | P&L financial summary & per-product profitability |
| `/api/v1/webhooks` | `WebhooksController` | Inbound Shopify, eBay, and Custom REST webhooks + eBay challenge verification |
| `/api/v1/notifications` | `NotificationsController` | System, inventory, integration, and sync alert feed |
| `/api/v1/teams` | `TeamsController` | Organization member list & RBAC role updates |
| `/api/v1/audit` | `AuditController` | Audit trail queries |
| `/api/v1/settings` | `SettingsController` | Tenant configuration & currency/preferences |

---

## Frontend Pages & Navigation

All dashboard routes live in `apps/web/src/app`:

| Route | Purpose |
|---|---|
| `/login`, `/register` | User authentication & organization signup |
| `/dashboard` | Executive overview cards, channel breakdown & platform health |
| `/channels` | Connect Shopify/eBay/Custom stores, OAuth flows, `Import All`, `Sync Catalog`, `Sync Stock`, `Sync Price` |
| `/products` | Master Canonical Catalog, store counts, channel filters, `0-Mapped Products`, multi-channel publish, unmap/delete |
| `/products/new` | Create new master products & variants |
| `/mappings` | Manage active variant-to-listing mappings & mapping suggestions |
| `/unmapped-products` | Recover/remap or permanently remove unmapped channel listings |
| `/inventory` | Live stock levels (`Tracked`, `Available`), `Data Changed` filter, channel sync modal, Audit Ledger tab |
| `/csv` | CSV upload, auto/custom column mapping, Differential Comparison, row editing, Apply + Store sync, export, Job History |
| `/orders` | Unified order table, fulfillment modal, order cancellation |
| `/pnl` | Revenue, COGS, fees, margins, and SKU-level profit/loss breakdown |
| `/sync-jobs` | Background sync job monitor, retry & clear history |
| `/notifications` | Notification inbox |
| `/teams` | Team roster & role permissions (`OWNER`, `ADMIN`, `MANAGER`, `MEMBER`, `VIEWER`) |
| `/settings` | Organization workspace settings |

---

## Environment Configuration

See [`.env.example`](file:///c:/Users/acer/Desktop/nr/multichannel-platform/.env.example) for the full template. Key variables used by `services/api/src/config/index.ts` and `apps/web`:

| Variable | Description | Default / Notes |
|---|---|---|
| `PORT` | Backend Express API port | Defaults to `5050` in `services/api/src/config/index.ts` (`5000` in `.env.example`) |
| `NEXT_PUBLIC_API_URL` | Frontend API base URL | Defaults to `http://localhost:5050/api/v1` in `apps/web/src/lib/api.ts` |
| `MONGODB_URI` | MongoDB connection string | `mongodb://127.0.0.1:27017/multichannel_platform` |
| `JWT_SECRET` / `JWT_REFRESH_SECRET` | JWT signing secrets | Required in production |
| `ENCRYPTION_KEY` | 64-hex-char (32-byte) key for encrypting channel tokens | Required in production |
| `REDIS_HOST` / `REDIS_PORT` | Redis connection for BullMQ queues | `127.0.0.1:6379` |
| `SYNC_POLL_INTERVAL_MS` | Background `SyncSchedulerService` interval | `30000` (30s) |
| `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` / `SHOPIFY_SCOPES` / `SHOPIFY_REDIRECT_URI` / `SHOPIFY_WEBHOOK_BASE_URL` | Shopify OAuth & webhook config | Optional if using manual store Admin tokens |
| `EBAY_CLIENT_ID` / `EBAY_CLIENT_SECRET` / `EBAY_RUNAME` / `EBAY_ENVIRONMENT` | eBay Sandbox OAuth app credentials (+ `EBAY_PROD_*` for Production) | `SANDBOX` or `PRODUCTION` |

---

## Local Setup & Running

### 1. Prerequisites
- **Node.js** `>= 20.x`
- **MongoDB** (local `127.0.0.1:27017` or MongoDB Atlas URI)
- **Redis** (optional for API; used by `services/worker` on `127.0.0.1:6379`)

### 2. Install Dependencies
```bash
cd multichannel-platform
npm install
```

### 3. Configure Environment
- Create `multichannel-platform/.env` (or `services/api/.env`) from `.env.example` with your `MONGODB_URI`, `JWT_SECRET`, `ENCRYPTION_KEY`, and Shopify/eBay app keys.
- Create `apps/web/.env.local` setting `NEXT_PUBLIC_API_URL=http://localhost:5050/api/v1` (matching your API `PORT`).

### 4. Build All Workspaces
```bash
npm run build
```

### 5. Run Services
```bash
# Run API, Worker, and Web concurrently
npm run dev

# Or run individually:
npm run dev:api     # Express API (default port 5050)
npm run dev:worker  # BullMQ background worker
npm run dev:web     # Next.js frontend (port 3000)
```

---

## Testing

Tests live in `multichannel-platform/tests/` and run via **Vitest**:

```bash
# Run all test suites
npm test

# Run specific suites
npx vitest run tests/csv_numeric_differential.test.ts tests/csv_reupload_persistence.test.ts
npx vitest run tests/csv_mappings.test.ts
npx vitest run tests/ebay-sync.test.ts tests/ebay_oauth.test.ts tests/ebay_active_count_and_resurrection.test.ts
npx vitest run tests/order_lifecycle_multistore.test.ts tests/products.test.ts tests/inventory.test.ts
```

| Test Suite | Coverage |
|---|---|
| `auth.test.ts` | Registration, login, JWT & tenant context |
| `products.test.ts` | Master product/variant creation & catalog endpoints |
| `inventory.test.ts` | Inventory stock adjustments & P&L calculations |
| `csv_numeric_differential.test.ts` | Currency symbol & EU/US numeric parsing, explicit `0` vs blank cells |
| `csv_mappings.test.ts` | CSV preview, inspect, import & `InventoryMovement` integration (MongoDB) |
| `csv_reupload_persistence.test.ts` | CSV re-upload permanence, store sync push & dirty-flag overwrite protection |
| `ebay_oauth.test.ts` | eBay OAuth consent URLs, code extraction & token exchange |
| `ebay-sync.test.ts` | Outbound eBay publish failure/success mapping & bidirectional reconciliation |
| `ebay_active_count_and_resurrection.test.ts` | Active count filtering & `ENDED` tombstone non-resurrection |
| `unmapped_products.test.ts` | Unmapping, store deletion, remapping & bulk publishing |
| `order_lifecycle_multistore.test.ts` | Webhook order reservation, fulfillment deduction & cancel restock |
| `webhooks_ssrf.test.ts` | Shopify webhook HMAC signatures, idempotency & SSRF URL guards |

---

## Known Scope & Operational Notes

- **eBay Listing Fetch Limit**: `EbayService.getInventoryItems` and `fetchActiveListingsFromTradingApi` currently request page 1 (`limit=100`); seller accounts with >100 active eBay listings require pagination support before relying on automated reconciliation.
- **eBay Order Sync**: Shopify ingests orders in real time via `orders/create` / `orders/paid` webhooks, whereas eBay order polling/webhooks and outbound fulfillment tracking pushes are not yet implemented.
- **Shopify Webhook Topics**: `WebhooksController.handleShopify` processes `orders/create`, `orders/paid`, `inventory_levels/update`, `products/create`, and `products/update` (`products/delete` is registered during setup but not yet handled inbound).
- **Shopify Warehouse Location**: `ShopifyService.getLocationId` resolves to the primary/first active Shopify location.

---

## Additional Documentation
- [System Architecture](file:///c:/Users/acer/Desktop/nr/multichannel-platform/docs/ARCHITECTURE.md)
- [Database Schema & Models](file:///c:/Users/acer/Desktop/nr/multichannel-platform/docs/DATABASE.md)
- [Channel Integrations](file:///c:/Users/acer/Desktop/nr/multichannel-platform/docs/INTEGRATIONS.md)
- [Implementation Plan](file:///c:/Users/acer/Desktop/nr/multichannel-platform/docs/IMPLEMENTATION_PLAN.md)
- [Progress Log](file:///c:/Users/acer/Desktop/nr/multichannel-platform/docs/PROGRESS.md)
