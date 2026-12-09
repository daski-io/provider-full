# Adding a service

This guide turns the compiled `dummy` module into a real provider-owned Daski
service. If you already expose a product through HTTP or MCP, begin with
[integrating an existing product](integrating-existing-product.md). Then read
the [architecture](architecture.md) and [security model](../SECURITY.md).

## 1. Define the offering with Daski

Before coding, agree on the public service and paid skill contract with your Daski
provider-onboarding contact:

- service slug, version, taxonomy, and jurisdictions;
- skill ids, required/optional fields, examples, and fulfillment mode;
- free versus paid skills and atomic-USDC pricing behavior;
- one-shot versus durable fulfillment;
- asset types, lifecycle, ownership, and any owner-only actions;
- supplier/compliance dependencies and human-party data;
- closed input/result schemas, deadlines, capacity, and Testnet admission.

A skill id is an operation inside your service. Registration hashes its
immutable contract and creates the reviewed runtime listing/payment coordinate.
Changing schema, pricing, capacity, deadline, ownership, or action semantics
creates a new contract version and requires renewed Testnet registration.

Do not invent signed artifact values. Daski onboarding issues a consistent
Testnet set after the service contract is reviewed.

## 2. Copy and rename the dummy

Choose a lowercase kebab-case slug:

```bash
cp -r src/services/dummy src/services/report-builder
```

Rename exported symbols and files where useful. Replace every dummy-specific
identifier, description, field, and test. Remove the Base-mainnet dummy guard
from the copied module and add the live/sandbox checks your own service needs.

Do not register the copied service yet; keep the repository compiling as you
work.

A typical service folder is:

```text
src/services/report-builder/
  adapter.ts
  config.ts
  index.ts
  manifest.ts
  validation.ts
  skills/
  docs/
    index.md
    <skill-id>.md
  tests/
    reportBuilder.test.ts
```

Add `migrations.ts`, `workers/`, `clients/`, `readiness.ts`, or other
folders only when the service actually needs them.

## 3. Write the manifest and skills

`manifest.ts` is public marketplace data:

```typescript
import type {
  ServiceManifest,
} from "../../core/serviceRegistry/types.js";
import { defineSkills } from "../../core/serviceRegistry/types.js";
import { reportSkillContracts } from "./skillContracts.js";

export const manifest: ServiceManifest = {
  slug: "report-builder",
  version: "1",
  name: "Report Builder",
  categoryFamily: "data",
  serviceType: "data-other",
  jurisdictions: ["global"],
  description: "Builds a structured report from supplied source material.",
  turnaroundEstimate: "< 2 minutes",
  serviceLifecycle: "asset-lifecycle",
  dispatchMode: "one-shot",
  defaultFulfillmentMode: "automated",
  supplier: "report-engine",
  assetLifecycle: {
    report: {
      states: ["active", "deleted"],
      terminalStates: ["deleted"],
      transitions: [
        { from: null, to: "active", skill: "create-report" },
        { from: "active", to: "deleted", skill: "delete-report" },
      ],
    },
  },
};

export const skills = defineSkills([
  {
    id: "create-report",
    name: "Create Report",
    description: "Creates a report from a title and source text.",
    examples: ["Create a report titled 'Quarterly review' from this source"],
    pricing: { USDC: { type: "one-time", fixed_amount: "1000000" } },
    fulfillmentMode: "automated",
    requiresAssetOwnership: false,
    assetType: "report",
    requiredFields: ["title", "source"],
    optionalFields: ["format"],
    humanParties: "none",
  },
], reportSkillContracts);
```

Define the closed machine contract separately in `skillContracts.ts` so input
and terminal results are both bounded and hashable:

```typescript
import type { SkillContractDefinition } from "../../core/serviceRegistry/types.js";
import { inputContract, schema } from "../../core/serviceRegistry/types.js";

export const reportSkillContracts: Record<string, SkillContractDefinition> = {
  "create-report": {
    inputSchema: inputContract(["title", "source"], ["format"], {
      title: schema.string(120),
      source: schema.string(20_000),
      format: schema.optionalString(20),
    }),
    resultSchema: schema.object({
      reportId: schema.string(128),
      summary: schema.string(2_000),
    }, ["reportId", "summary"]),
    capacity: { maxOpenOrders: 20 },
    deadlines: { dispatchSeconds: 300, fulfillmentSeconds: 86_400 },
  },
};
```

Core publishes every contract with the gateway's closed key set
(`inputSchema, resultSchema, pricing, paymentRequired, requiresAssetOwnership,
assetType, fulfillmentMode, purchaseReadiness, capacity, deadlines,
assetAction`), with `purchaseReadiness: null` because generic core has no
payer-DNS purchase prerequisite, and always publishes both deadlines. An
undeclared deadline takes the gateway's sealed default (`dispatchSeconds: 300`,
`fulfillmentSeconds: 2592000`). Registration refuses a `fulfillmentSeconds`
below `dispatchSeconds + 300`: when an initial dispatch is lost, the gateway may
replace it only after the envelope's `validBefore` (`dispatchSeconds`) plus 60
seconds, the replacement is fulfilled synchronously within the gateway's
120-second provider timeout, and core keeps a reviewed 120-second margin for
refusal backoff, status polling, transport timeouts and clock tolerance. The
gateway stops re-dispatching a paid order once `fulfillmentSeconds` have
passed since it observed the release, so a shorter window makes a lost
dispatch unrecoverable. Declare the window your slowest legitimate fulfilment
needs, including queueing, retries and human review.

Rules enforced at registration include:

- service, type, and skill ids use stable kebab-case;
- jurisdiction is `global` alone or unique ISO 3166-1/3166-2 codes;
- each skill has valid pricing and fulfillment mode;
- every skill has non-placeholder documentation;
- `dispatchSeconds` is 30 to 86,400 and `fulfillmentSeconds` is at least
  `dispatchSeconds + 300` (at most 31,536,000); and
- an ephemeral task is free, open, automated, terminal, and creates no durable
  business state.

Use the taxonomy guide rather than creating a new category family. Coordinate a
new `serviceType` with Daski.

## 4. Validate input once, use it twice

Put deterministic validation in `validation.ts` and call it from both
`quote()` and the executor.

`quote()` runs before payment. Return structured field errors instead of
throwing for buyer-correctable input:

```typescript
async quote(
  skillId: string,
  args: Record<string, unknown>,
): Promise<QuoteResult> {
  if (skillId !== "create-report") {
    return {
      ok: false,
      errors: [{
        field: "skillId",
        code: "unknown_skill",
        message: "unknown skill",
      }],
    };
  }

  const errors = validateCreateReport(args);
  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    amount: 1_000_000n,
    currency: "USDC",
  };
}
```

If the price depends on a supplier quote, validate the input first, bound the
supplier call, and return the exact amount. When fulfillment will pay a
supplier, for fixed and dynamic listings alike, also return the supplier's
current price for this request as `supplierCost: { supplier, currency,
amount }` (a supplier id, an upper-case currency code and a non-negative
decimal string). Core validates it strictly, refusing the quote as
unavailable when it is malformed, and records it with the configured price
tolerance as the order's supplier-cost ceiling (see
[Supplier-cost ceilings](#supplier-cost-ceilings)). A service never builds
the ceiling itself.

`quote()` runs for fixed listings too. Core always signs the admitted listing
price for a fixed listing: return the same amount, and use `ok: false` to
decline a request. A different amount stops new quotes until the listing is
re-registered. Returned `errors` become the gateway's
`fieldErrors: [{path, rule, message}]`; keep messages reviewed, buyer-facing
and free of submitted values.

Two optional, read-only adapter hooks run on the quote endpoint:

- `requestReadiness(skillId, args, { payer, signal })` checks mutable product
  prerequisites before each new quote and returns `{ ready: true }` or
  `{ ready: false, fieldErrors }`. `payer` is the quote's lowercase payer or
  `null`; refuse `null` if the product needs an identified payer. Honor
  `signal` (core allows 5 s). Never reserve, purchase or start work here, and
  never rely on it after payment: a funded dispatch is not re-gated by it.
- `intake(skillId, selectors)` describes context-specific intake
  requirements (`requiredFields`, `selectorsRequired`, `fieldErrors`,
  `supported`, `normalizedSelectors`) for signed intake discovery.

Never log request data to debug validation.

## 5. Implement fulfillment

Core calls `execute` at most once per admitted paid order, usually inside the
dispatch request. When that request dies before the call, a worker on any
replica makes the call later, possibly after the gateway's dispatch deadline
but within the order's admitted fulfillment duration; once the call has
started it is never made again. Return `working` for work that continues in
your own durable jobs.

Report a definite business failure by returning
`{ status: "failed", error: "<reviewed code>", message: "<reviewed text>" }`,
never by throwing. Once the call started, core signs a failure only for that
result, a supplier's typed rejection (`SupplierClientError` classified
`supplier_rejected`) or the admitted ceiling's `SupplierCostCeilingError`.
Anything else `execute` throws, an unrecognized error included, may follow a
supplier call that acted (for example, a response that fails to parse after
the operation succeeded), so the order stays `working` and is flagged for
reconciliation instead of failing.

Dispatch from the adapter by exact skill id:

```typescript
export class ReportBuilderAdapter implements FulfillmentAdapter {
  async execute(
    skillId: string,
    task: TaskContext,
    data: Record<string, unknown>,
  ): Promise<AdapterResult> {
    switch (skillId) {
      case "create-report":
        return executeCreateReport(task, data);
      default:
        throw new Error(`Unknown skill: ${skillId}`);
    }
  }

  async handleInput(): Promise<AdapterResult> {
    return { status: "failed", message: "Additional input is not supported." };
  }

  async cancel(): Promise<void> {
    // Clean up reversible external state or refuse safely.
  }

  async quote(
    skillId: string,
    data: Record<string, unknown>,
  ): Promise<QuoteResult> {
    // Validate and quote as shown above.
  }
}
```

An executor returns one of `working`, `input-required`, `completed`, or
`failed`. Buyer-visible outputs are artifacts. To provision a first asset,
return:

```typescript
return {
  status: "completed",
  message: "Report created.",
  artifacts: [{
    name: "report_created",
    data: { reportId, format },
  }],
  asset: {
    assetType: "report",
    assetIdentifier: reportId,
    assetData: { format },
  },
};
```

Core links a new asset to the wallet-authorized payer. Do not accept an owner
wallet in service input. For an existing asset, mutate it through a durable,
authorized path and do not return a second provisioning block.

Every artifact a paid order records counts toward its result, progress
updates included. For a flat paid result schema the gateway merges the data
of every artifact of the completed order and refuses the whole result when
one artifact holds a key the schema does not declare, carries a part that is
not data (a file or a bare name), or two artifacts disagree on a key. One
progress artifact with a stray `state` field makes the order's result
unreadable to the buyer. Put progress in `message`, or in artifacts whose
keys the result schema declares and that never contradict the final ones.
The tests enforce this: with the paid-artifact contract switched on
(`test/setup.ts`, `src/core/engine/paidArtifactContract.ts`), result
persistence refuses an artifact the gateway would refuse, under the skill's
current or any retained contract. Production never checks it, because a
refusal after the supplier finished would strand a paid order.

### Owner-only assets

An existing asset's owner has one authority: `getCurrentAssetOwner(assetId)`
and `assetOwnedBy(assetId, payer)` in `src/core/db/queries/assetOwnership.ts`.
Never derive an owner from `transactions.standard_payer`, an order id, a
request field or a cached copy; the architecture gate refuses a second
derivation. Core admits owner-only work (wallet actions and owner-only paid
skills) under the asset owner fence, records the owner's version, and
withholds a result whose owner changed before it was persisted or released,
so an adapter does not repeat those checks. A service worker that finishes
owner-only work later must persist the result through `processAdapterResult`
too, and must not hold a database transaction across a supplier call.

The `assets` facet binds wallet actions as well as paid lookups:
`assetLookupStatuses(skillId)` names the lifecycle states an action may act
on (active only when omitted), and when `assetIdentifierFromData(skillId,
data)` returns an identifier, an action whose input names another one is
refused. Return canonical identifiers.

A service that delivers information about an asset to its owner (an email, a
protected document, a notice) must send it through `deliverAssetInformation`
from `src/core/standardRail/assetDeliveryAdmission.ts`, passing the
`beforeSend` hook it supplies to `sendEmail` (or calling it immediately
before any other bounded outbound call). Resolve the recipient in its
`prepare` callback, through the database connection it receives, rather than
from a contact cached before the delivery was admitted:

```typescript
await deliverAssetInformation({
  assetId,
  purpose: "report.ready",
  prepare: (db, owner) => loadOwnerContact(db, owner.payer),
  send: ({ prepared, beforeSend }) => sendEmail({
    to: prepared.email, subject, bodyText, sentBy: "system",
    fromAddress, idempotencyKey: `report-ready:${assetId}:${reportId}`,
  }, { beforeSend }),
});
```

A refusal there is final for that email; an infrastructure failure leaves it
retryable under the same idempotency key, which must therefore name the
logical message, not the attempt.

### Results behind an owner action

When part of what a buyer paid for is not in the order's artifact but comes
from an owner action on the asset the order created (an API key from
`get-api-key`, a document from `download-document`), declare it with
`fulfillment.orderDeliverables`. After `FULFILLED`, a buyer's agent fetches
an order's deliverables: the artifact, then each owner action listed here.
Without the declaration it stops at the artifact and never learns that the
key or document exists.

```typescript
fulfillment: {
  adapter,
  async orderDeliverables({ skillId, assetId }) {
    if (skillId !== "create-report" || !assetId) return [];
    const asset = await getAssetById(assetId);
    if (!asset) return [];
    return [{
      actionId: "download-report",
      assetType: asset.type,
      providerAssetId: asset.id,
      input: { reportId: asset.identifier },
      label: "Report (PDF)",
    }];
  },
},
```

Core calls it on the artifact read of a completed order, with the asset core
linked to the order (`assetId`, null when none), and adds one standard data
part to the task it answers, in its own `deliverables` artifact
(`src/core/standardRail/orderDeliverables.ts`):

```json
{"kind": "data", "data": {"https://daski.io/deliverables/v1": {"items": [
  {"kind": "artifact"},
  {"kind": "owner-action", "actionId": "download-report", "assetType": "report",
   "providerAssetId": "<uuid>", "input": {"reportId": "rpt_0001"}, "label": "Report (PDF)"}
]}}}
```

- **Each action** must be one of your skills with an `assetAction` contract,
  published in your signed asset-action catalog, and not `destructive`; the
  item's `assetType` must be the one the catalog names for it. The gateway
  checks every item against that catalog and drops one that fails, without
  failing the artifact read.
- **The item** carries `actionId` (`^[a-z0-9][a-z0-9-]{0,95}$`),
  `providerAssetId` (a lowercase UUID), `input` (a flat object of at most 16
  keys and 2 KiB; keys match `^[A-Za-z][A-Za-z0-9_]{0,63}$` and are never
  `operation`; values are null, a boolean, a finite number or a string of at
  most 256 characters) and an optional `label` of 1 to 64 characters.
  `deliverableLabel` turns a display text, such as a document title, into
  one. An item may also carry `kind: "owner-action"`; core writes it either
  way. Core leaves out a malformed or repeated item (an input key such as
  `constructor` included) and lists at most 32, the artifact included, in at
  most 16 KiB.
- **Pointers only.** Never put a secret in an item: the secret comes from the
  action, which the payer's wallet authorizes on its own. The part rides on
  every artifact read, read-capability reads included, so never put a
  protected identifier (`security.protectedAssetIdentifiers`) or a protected
  artifact field in `input` either. The part is not in the frozen terminal
  projection, so no attestation changes.
- **Fast.** Read your own records only, never a supplier. Core waits at most
  three seconds and then answers the artifact without the part.
- **Only when asked.** A gateway released before the part refuses the whole
  artifact read on it, so core adds it only when the lifecycle POST names
  `deliverables` in `daski-order-status-additions`. A failing or empty
  `orderDeliverables` leaves the artifact as it was.

When the artifact is the whole result (credentials or server details in its
data), declare nothing.

### External supplier writes

For non-convergent supplier mutations, use the core supplier-operation journal
with a stable logical key. Persist intent before the call. If the response is
ambiguous, reconcile the supplier's authoritative state. Never blindly repeat a
purchase, provisioning request, filing, or other non-idempotent action.

Implement bounded classification, retry, circuit-breaker, cancellation, and
recovery tests alongside the service.

Buyer `input` and `cancel` reach `handleInput()` and `cancel()` at most once
per durable action identity at a time, with `task.lifecycleAction`. Core
claims the identity before calling you and commits it with the state you
produce, so a buyer's retry under a fresh authorization never calls you again
after a committed outcome. When your call throws anything other than
`CancellationRefusedError` (a definite refusal that changed nothing), or core
fails after you returned, core cannot know whether you acted: the next attempt
calls you again with `task.lifecycleAction.resumed` set. Key every supplier
operation of the action on `task.lifecycleAction.idempotencyKey`, which every
attempt shares, and on a resumed call reconcile the supplier's authoritative
state before acting; never repeat the mutation blindly. Throw
`CancellationRefusedError` only when nothing changed.

### Supplier-cost ceilings

A quote that may spend externally reports the supplier's current price as
`supplierCost`. Core records it with the quote as a ceiling, together with
the price tolerance in force (`SUPPLIER_PRICE_TOLERANCE_PERCENT`, default
10):

```json
{ "kind": "supplier-cost-ceiling-v2", "supplier": "report-supplier", "currency": "USD",
  "quotedAmount": "4.25", "tolerancePercent": "10" }
```

At dispatch admission core binds the same value immutably to the task
(`TaskContext.supplierCostCeiling`; a database trigger refuses any later
change), so a later tolerance change never alters an admitted order. A
planned spend for the same supplier and currency is admitted while
`amount * 100 <= quotedAmount * (100 + tolerancePercent)`, computed
exactly: with 4.25 quoted and 10 percent, up to 4.675 is spent and 4.676 is
refused. `supplierCostLimit(ceiling)` returns that limit as a decimal string
for display or for a supplier API that takes a maximum price. Compare every
planned supplier operation with the ceiling before spending:

```typescript
await runSupplierOperation({
  serviceId: task.service_id,
  transactionId: task.id,
  opKey: `purchase:${task.id}`,
  kind: "report-supplier.purchase",
  request: purchase,
  spend: {
    ceiling: task.supplierCostCeiling,
    planned: { supplier: "report-supplier", currency: "USD", amount: purchase.cost },
  },
  execute: () => supplier.purchase(purchase),
  reconcile: () => supplier.findPurchase(purchase.reference),
});
```

The check runs after any earlier attempt was reconciled and immediately
before `execute`. A missing ceiling, another supplier or currency, or an
amount above the quoted amount plus the tolerance throws
`SupplierCostCeilingError` without calling the supplier and closes that
operation key as not applied; a different planned spend needs a new key.
Retries, buyer input and reviewed re-execution reuse the admitted ceiling;
read it with `admittedSupplierCostCeiling(task.metadata)` in a worker. A
supplier price increase within the tolerance is absorbed by the provider; a
changed supplier price never authorizes another buyer charge. Orders quoted
by an earlier release may carry a `supplier-cost-ceiling-v1` ceiling, whose
`maximumAmount` admits exactly that amount with no tolerance. No-spend
services report no supplier cost and get no ceiling.

## 6. Add service configuration

Parse service variables in `src/services/report-builder/config.ts`. Reject
malformed or missing live values during import/registration and add explicit
mainnet gates:

```typescript
import { z } from "zod";
import { config as coreConfig } from "../../core/config.js";

const schema = z.object({
  REPORT_ENGINE_API_KEY: z.string().min(1),
  REPORT_ENGINE_SANDBOX: z.enum(["true", "false"]),
});

const serviceConfig = schema.parse(process.env);

if (coreConfig.CHAIN_ID === 8453 && serviceConfig.REPORT_ENGINE_SANDBOX === "true") {
  throw new Error("report-builder requires the live supplier on Base mainnet");
}
```

Use a strict boolean parser if accepting multiple boolean spellings. Pin and
review supplier base URLs in code; do not accept arbitrary endpoint variables.
Send requests through the core outbound HTTP/SSRF boundary, never direct
`fetch`.

## 7. Add migrations and seed only if needed

Core `transactions`, `assets`, artifacts, jobs, email, reviews, and supplier
journal cover many services. Add a service table only for service-owned state.

Module migrations are append-only `{ name, sql }` objects:

```typescript
export const reportBuilderMigrations: ServiceMigration[] = [{
  name: "001_reports",
  sql: `
    CREATE TABLE report_builder_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      transaction_id TEXT NOT NULL REFERENCES transactions(id),
      state TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TRIGGER report_builder_reports_runtime_epoch
      BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON report_builder_reports
      FOR EACH STATEMENT EXECUTE FUNCTION provider_require_runtime_epoch()
  `,
}];
```

Wire them through `operations.migrations`. Migration names and SQL are
checksummed after application; never edit an applied migration. Add a new one.
The trigger joins the table to the core runtime epoch barrier, so a process
built before a later incompatible schema change cannot write it
([architecture](architecture.md#capabilities-and-compatibility)).

Use `operations.seed` only for idempotent service-owned initialization.

## 8. Add docs

Create `docs/index.md` and exactly one `docs/<skill-id>.md` per skill. Explain:

- what the service/skill does and does not do;
- access and payment requirements;
- every field, type, bound, and conditional requirement;
- price/quote behavior;
- artifacts and asset lifecycle;
- timing, supplier/human dependencies, cancellation, and failure semantics;
- data handling and any human-party requirement; and
- at least one valid request example.

Wire the files into `ServiceModule.protocol.docs` as the dummy does.
Registration rejects missing, blank, and placeholder docs.

## 9. Add optional facets deliberately

Only add a facet when your product needs it:

- `operations.readiness`: required worker ids and live invariants;
- `operations.startWorkers`: durable worker startup with a stop function;
- `operations.waitSupervision`: the poller that durably owns long supplier
  waits of paid tasks (see below);
- `fulfillment.orderDeliverables`: the owner actions that deliver the rest of
  a completed order's result (see [Results behind an owner
  action](#results-behind-an-owner-action));
- `security.redactSensitiveFields`: service-specific prompt/review redaction;
- `security.protectedDataSinks`: rotation for encrypted service columns/JSON;
- `security.protectedAssetIdentifiers`: encrypt sensitive identifiers while
  preserving lookup;
- `protocol.routes`: service-specific HTTP routes under the core boundary;
- `protocol.inboundEmail`: bounded recipient interception with the trust
  boundary below;
- `agents`: bounded tools with explicit authority;
- `screening`: subject extraction and required provider-policy scopes;
- `admin`: service controls with mandatory audit/transaction behavior; and
- `assets`: canonical identifier and ownership lookup behavior.

### Inbound email trust boundary

Webhook authentication proves that the HTTP request passed the configured
Postmark boundary. It does not authenticate the person or organization named
in an email's `From`, `Reply-To`, headers, or body.

Core evaluates the unique Postmark SPF, aligned-DKIM, and SpamAssassin signals
once at ingress and persists fail-closed verdicts on `InboundEmailRow`:

- `postmark_sender_authenticated` is true only for complete passing SPF and
  aligned-DKIM signals; and
- `postmark_spam_safe` is true only for a complete non-spam verdict below the
  admitted score threshold.

Missing, incomplete, or duplicate verdict headers produce `false`. A service
must consume these booleans rather than reinterpret raw `Authentication-Results`
or other message-controlled headers. Even a true verdict is not business
authorization: normalize and pin the expected participant or use a
service-owned sender/domain allowlist before correspondence can affect state.
Email alone must never authorize payment, ownership, a destructive asset
action, or an arbitrary recipient/body supplied to an outbound relay.

Keep `match(recipient)` deterministic and bounded. Exactly one active service
may match a recipient, and `handle(row)` must be idempotent because webhook and
worker delivery can repeat. Treat bodies, links, and attachments as untrusted.
The starter does not persist or relay inbound attachments; adding that
capability requires explicit request/count/byte limits, encrypted storage,
content handling policy, malware controls or isolated human review, retention,
and replay tests. Postmark's SpamAssassin processing does not scan attachment
content.

### Atomic service-owned admin state

When a service admin action must change both a core asset and service-owned
database state, use `commitAdminAssetMutation`. Its optional
`additionalMutation(db)` callback receives the same transaction used for the
asset update and mandatory audit. If the callback or audit fails, all database
changes roll back.

The callback is for short, deterministic database writes through the supplied
`Queryable`. Do not perform supplier, network, model, email, or other
irreversible work while holding the transaction. Journal and reconcile those
effects through the normal service workflow.

Pre-execution model review is advisory policy, not input validation or
authorization. Choose `onError: "escalate"` for a fail-closed skill. Project
only the minimum safe data through `buildPreExecuteReviewData`.

### Long supplier waits

The core task watchdog raises a `stuck_standard_task` incident for a
`working` paid task without progress for 15 minutes. A service whose tasks
legitimately wait hours or days on an outside party declares the poller
that owns those waits:

```typescript
operations: {
  readiness: { requiredWorkers: ["report-poller"] },
  waitSupervision: {
    worker: "report-poller",
    // Of taskIds, those a live durable job or service row of yours drives now.
    supervisedTasks: async ({ db, taskIds }) => new Set((await db.query<{ id: string }>(
      "SELECT transaction_id AS id FROM report_builder_reports WHERE transaction_id = ANY($1) AND state = 'polling'",
      [taskIds],
    )).rows.map((row) => row.id)),
  },
},
```

The worker must be one of the service's required workers. A task counts as
supervised only while the hook returns it and that worker's heartbeat is
healthy, so a dead poller is flagged like any stall; there is no way to
declare a service merely slow. Supervision never pauses the order's
admitted fulfillment duration: past it the order is marked overdue
(`overdue_standard_task`) and stays open for a late result. For a product
that returns a job id, follow
[Wrapping a product that returns a job id](existing-async-products.md).

## 10. Assemble the module

If screening is required, place the provider-owned policy/vendor adapter under
`src/providerExtensions/<name>/` and wire it only through
`src/providerScreening.ts`. The service declares subjects and scopes; it
must not import the extension or know which vendor implements the policy.

```typescript
export const reportBuilderService: ServiceModule = {
  manifest,
  skills,
  fulfillment: {
    adapter: new ReportBuilderAdapter(),
  },
  protocol: {
    docs: {
      service: readDoc("index"),
      skills: Object.fromEntries(
        skills.map((skill) => [skill.id, readDoc(skill.id)]),
      ),
    },
  },
  operations: {
    migrations: reportBuilderMigrations,
    readiness: reportBuilderReadiness,
  },
  assets: {
    assetIdentifierFromData(skillId, data) {
      if (skillId !== "create-report") return null;
      return typeof data.reportId === "string" ? data.reportId : null;
    },
  },
};
```

Keep each concern in its facet. Do not work around the contract by importing a
service from core.

## 11. Keep tests with the service

Put tests in `src/services/report-builder/tests/`. Begin with the dummy
suite's coverage and add the risks your service introduces:

- docs exactly cover declared skills;
- valid/invalid/free/paid quotes;
- execute revalidation;
- exact field bounds, including Unicode code-point boundaries;
- artifacts and canonical, collision-safe asset identifiers, persisted
  through core with the service registered (`registerService`), so the
  paid-artifact contract knows the skill's paid result schemas and checks
  every paid order's progress and final artifacts;
- supplier success, rejection, retry, ambiguity, and reconciliation;
- idempotency, repeated equivalent inputs, and concurrent attempts;
- cancellation before and after each irreversible boundary;
- readiness in sandbox/live modes;
- protected-data redaction and rotation;
- screening allow/reject/hold/unavailable, when applicable; and
- owner/action signature mismatch, expiry, delay, and replay, when applicable.

Run a co-located suite directly:

```bash
npm run test:run -- src/services/report-builder/tests
```

Do not leave service-specific tests under root `test/`.

## 12. Register the service

Update only `src/providerServices.ts`:

```typescript
import type { ServiceModule } from "./core/serviceRegistry/types.js";
import { reportBuilderService } from "./services/report-builder/index.js";

export const providerServices: ServiceModule[] = [reportBuilderService];
```

Remove the dummy import and folder when you no longer need the reference.

If the service requires a provider screening policy, implement it under
`src/providerExtensions/<name>/`, outside both core and service code, then
install it through `src/providerScreening.ts`. The service declares
subjects/scopes; the extension declares policy/vendor. A screened service
the active policy has no binding for (or a `null` one) still registers, so
it can ship before its binding: it stays off sale on its own until the
policy names it. Its quotes and intake answer `503 service_unavailable` and
its new work waits (`screening policy has no binding for this service`),
while the provider boots, every other service keeps selling and every
order's reads, status and lifecycle calls keep answering. A missing
extension or scope still stops registration.

## 13. Register the reviewed contracts

Paid skills and asset actions are derived from the installed `ServiceModule`
contracts; do not create a second allowlist. Add only action definitions that
match the reviewed signed catalog, including exact destructive and replay
classifications.

After deploying the public candidate and receiving Testnet approval, run with
explicit operator authorization:

```bash
npm run daski:register -- --gateway https://<daski-testnet-gateway> \
  --service report-builder
```

Registration rejects missing, extra, duplicate, stale, differently hashed, or
differently classified contracts. It verifies gateway preparations and runtime
commitments before promoting append-only catalog heads. That exactness is a
release boundary, not a nuisance to bypass.

Send the final manifest, input/result schemas, pricing mode, service and skill
ids, provider identity, and action definitions through Daski Testnet
onboarding. Install the returned artifacts together.

### Changing a published contract

Orders, jobs and lifecycle calls run under the contract their listing
version published, for as long as they exist; only new sales use the current
contract. Changing a price, capacity or deadline needs nothing more: core
enforces each version's own committed terms. Changing what the handler
executes (input or result schema, ownership, asset action or fulfillment
mode) needs the earlier contract retained, exactly as its card published it,
with a handler that honors it:

```typescript
{
  id: "build-report",
  // ...current contract...
  previousContracts: [{ contract: buildReportV1Contract, adapter: reportV1Adapter }],
},
```

Registration refuses a retained contract that duplicates another, lacks
valid schemas or has an incomplete adapter. Keep it until every listing
version that published it is retired (`npm run daski:register -- --retire-listing`
with the gateway's receipt); a build without it refuses those versions'
dispatches and fails their servicing instead of running them as the current
contract.

## 14. Verify locally and on Testnet

Run the complete local checks:

```bash
npm run typecheck
npm run typecheck:test
npm run lint
npm run lint:architecture
npm run docs:check
npm run test:run
npm run test:coverage
npm run test:critical-coverage
npm run test:mainnet-readiness
npm run build
```

Run `npm run doctor -- --stage=testnet`, then follow the
[onboarding checklist](onboarding.md). A passing diagnostic does not create or
approve signed standard-rail artifacts.

After a successful Testnet boot, inspect:

```bash
curl https://YOUR_PROVIDER/health/ready
curl https://YOUR_PROVIDER/.well-known/agent.json
curl https://YOUR_PROVIDER/agent-cards/report-builder.json
curl https://YOUR_PROVIDER/skills/report-builder.md
curl https://YOUR_PROVIDER/skills/report-builder/create-report.md
```

Finally exercise discovery, quote, one paid purchase, status/evidence,
ownership, actions, cancellation, and recovery through the Daski gateway. Keep
the Testnet identities and spend explicitly bounded and reconcile every
ambiguous payment before retrying.

Do not consider mainnet until the dummy is gone, all service-specific live
readiness checks exist, and Daski's coordinated security/release review is
complete.
