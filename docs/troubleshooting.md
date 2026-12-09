# Troubleshooting

Start with doctor. It is read-only, emits stable check codes, and deliberately
does not run migrations, registration, chain writes, deployments, or supplier
calls.

```bash
npm run doctor
npm run doctor -- --stage=testnet
npm run doctor -- --stage=mainnet
npm run --silent doctor -- --stage=testnet --json
```

Use `--live` only when you intend to make bounded read-only requests to the
configured provider health endpoint and Base RPC.

## Doctor codes

| Code | Meaning | Typical remedy |
| --- | --- | --- |
| `NODE_VERSION` | The process is not using Node 24 | Select/install Node 24, reinstall dependencies, rerun |
| `REPOSITORY_LAYOUT` | Required starter files are missing | Run from the repository root or restore the missing tracked files |
| `ENVIRONMENT_INPUTS` | Required names are missing or placeholders | Use [Configuration](configuration.md); request Daski-issued values rather than inventing them |
| `DATABASE_REACHABLE` | The SELECT-only PostgreSQL probe failed or server is too old | Start local Compose, fix URL/TLS/network, or use PostgreSQL 16+ |
| `SERVICE_COMPOSITION` | `src/services/` and `providerServices.ts` differ | Register/remove service imports deliberately and keep one composition point |
| `MAINNET_DUMMY_FORBIDDEN` | The reference dummy remains installed | Replace/remove dummy and its reviewed outcome before Mainnet |
| `STAGE_BINDINGS` | Chain, mode, environment, or public audiences disagree | Install one internally consistent Testnet/Mainnet configuration set |
| `RUNTIME_CONFIGURATION` | Core's actual environment schema rejects boot | Fix the named variables; never weaken the schema to accept a placeholder |
| `SIGNED_ARTIFACTS` | Signed domains, signatures, exact sets, expiry, or service references fail | Ask Daski onboarding for one new consistent artifact set |
| `LIVE_READ_ONLY_PROBES` | Opt-in provider liveness or RPC chain-id probe failed | Check public routing, TLS, readiness process, RPC, and stage |
| `MAINNET_WHITELIST_REQUIRED` | The external Daski Mainnet gate cannot be machine-verified | Request/retain approval through Daski Discord; no local flag can clear it |

Warnings are intentional stage information. A local warning about signed
artifacts is normal before onboarding. Testnet/Mainnet failures are release
blockers.

## Install and Node problems

### `npm ci` rejects the Node version

Confirm:

```bash
node --version
npm --version
```

The Node version must start with `v24.`. If you changed Node after installing,
remove/recreate dependencies using your normal clean-install workflow and rerun
`npm ci`. Do not loosen `package.json` engines to accommodate an older runtime.

### Lifecycle-script warning during `npm ci`

Review the exact package and current lockfile before allowing new lifecycle
scripts. The repository CI installs with `--ignore-scripts`; runtime behavior
must not depend on an unreviewed package install hook.

### Offline dummy command fails on JSON quoting

Use the shell-neutral committed requests:

```bash
npm run try-skill -- dummy echo
npm run try-skill -- dummy create-note
```

Passing raw JSON remains optional for quick experiments, but committed request
files are the portable path for PowerShell, cmd, Bash, and coding agents.

## PostgreSQL and Compose

### Docker is unavailable

Docker is a convenience, not a runtime requirement. Install/enable Docker with
the Compose plugin, or run a PostgreSQL 16+ database using your normal local
tooling and update `DATABASE_URL`.

### Port 55432 is already in use

Stop the other local service or change the host-side port in your fork's
`compose.yaml`, then make the same change in `DATABASE_URL`. Keep the bind
address on loopback.

### Local container starts but doctor cannot connect

Check:

```bash
docker compose ps
docker compose logs postgres
```

The expected local URL is:

```text
postgresql://daski_provider:local-only-provider-password@127.0.0.1:55432/daski_provider
```

Use `DATABASE_SSL_MODE=disable` only for this loopback service. Do not apply
that fix to a remote database; production requires verified TLS.

### Migrations or database roles fail in production

Production needs a distinct `MIGRATION_DATABASE_URL` with schema ownership and
a reduced `DATABASE_URL` runtime principal. Both need verified TLS. Do not give
the runtime role ownership/superuser privileges to clear the check. Follow the
database security error and inspect the migration/role posture on a disposable
candidate first.

### `this process predates the database schema and may not write …`

The database refused a write (SQLSTATE `55000`) from a process built for an
older schema: an image from before core migration 011, or one below the
schema's minimum runtime epoch, started or kept running after a newer build
migrated the database. This is the intended fail-closed overlap behavior.
Stop that process and run an image that supports the schema; earlier images
are not rollback targets. A build that stops with `database schema requires
runtime epoch N` is likewise older than the schema.

From a current image the error means its sessions lost their
`daski.runtime_epoch` declaration, which each pool session sets once when it
connects: a pooler must keep session state (a direct connection or session
pooling; transaction pooling is not supported). Reviewed manual maintenance
SQL must declare it first in its own session, for example
`SET daski.runtime_epoch = '1';`.

## Placeholder and configuration errors

### Startup prints one structured configuration error and exits

That is expected fail-closed behavior. Run doctor and fix the named variables.
The error intentionally omits their values. `.env.example` contains onboarding
placeholders and cannot start the full server by itself.

### `PROVIDER_WALLET_PRIVATE_KEY` is invalid

It must be `0x` followed by exactly 64 hexadecimal characters. Use a dedicated
environment wallet from a secret manager. Do not paste it into a command line,
issue, log, or support message.

### `PROVIDER_AGENT_ID` is invalid

It is an unsigned decimal ERC-8004 id, not a wallet address, service id, or
transaction hash. It comes from the authorized registration/binding flow.

### Encryption key equals the wallet key

Generate an independent 32-byte data-encryption key. Wallet signing and data
encryption must have separate blast radii.

### Production refuses HTTP, database TLS, webhook, proxy, or edge settings

These checks protect every long-lived deployment, including Testnet. Configure
real HTTPS, verified database TLS, distinct database roles, webhook
authentication, and the actual ingress topology. Do not switch `NODE_ENV` to
development in a deployed service to bypass them.

## Signed artifacts and audiences

### `SIGNED_ARTIFACTS` says configuration is malformed

Do not hand-edit the global-policy JSON, runtime catalog, or signed envelopes. Confirm the
entire value survived secret-manager/environment transport without line breaks,
shell expansion, truncation, or escaping changes. If uncertain, reinstall the
exact artifact supplied by onboarding.

### Signature or domain is invalid

Check that all artifacts belong to the same environment/revision and agree on:

- chain id and `STANDARD_RAIL_ENVIRONMENT`;
- gateway signer and audience;
- provider/gateway origins;
- provider agent id and control profile;
- a `validFrom` (admission, actions) that has started; and
- runtime-listing/action exact sets.

The `validBefore` dates of the global policy, the servicing admission, the
action catalog and its actions are informational: a past date is never the
reason for this error.

Ask Daski for a new set when any reviewed contract changes. Do not resign it
with the provider key.

### Runtime listing differs from the installed contract

Paid skills derive from installed service contracts. A promoted runtime head
must reproduce the same service/skill id, contract hash, price, schema,
capacity, deadline, provider intent, and splitter provenance. A foreign,
duplicate, or inconsistent head fails closed.

If boot reports an installed paid skill without a runtime listing, it is not
purchasable yet. Deploy the reviewed AgentCard and run the authorized
`npm run daski:register -- --gateway <origin> [--service <slug>]` workflow.
Do not insert or update catalog rows manually.

If boot logs `listing commitment drift`, the running build publishes a changed
skill contract while the old catalog head is still promoted. Startup remains
non-fatal so the gateway can read the new AgentCard; promptly run the reviewed
re-registration or the gateway will quarantine the service on card refresh.

### Asset-action catalog differs

Every action id, destructive flag, replay policy, schema, service, and
`validFrom` must match the signed catalog and servicing admission. A destructive action
also needs a binding confirmation schema/template and delay. Do not downgrade
classification to make the catalog load.

### Provider/gateway audience mismatch

Signed audiences bind exact public origins. `STANDARD_RAIL_PROVIDER_AUDIENCE`
must agree with `BASE_URL`; `STANDARD_RAIL_GATEWAY_ORIGIN` must agree with
`GATEWAY_BASE_URL`. A tunnel URL, staging host, and production host require
separate coordinated configuration when they differ.

## Identity, wallet, and contracts

### Admission stops with `identity_unverified`

Confirm the selected chain, `PROVIDER_AGENT_ID`, configured registries, and
wallet address derived from the private key. The canonical IdentityRegistry's
verified `agentWallet` must match. A provider identity cannot be repaired by
changing the service id.

### Registration helper would create or update state unexpectedly

Stop. Both `scripts/register-provider.mjs` and `npm run daski:register` are
mutating. Review their chain, addresses, agent/service ids, origin, wallet,
balances, gateway, and selected service/retirement flags with the onboarding
contact before authorizing them. Doctor and boot never invoke registration.
`npm run daski:register -- --gateway <origin> --check-only` is the read-only
forecast of what a run would do; see
[Gateway registration recovery](#gateway-registration-recovery).

### Identity helper refuses to mint a second agent

The helper finds an existing agent on the canonical IdentityRegistry, not only
through the Daski AgentIndex: a run that stopped between `register()` and the
index claim is found through the wallet's ERC-721 balance and its `Transfer`
events. Only an agent minted to the provider wallet is adopted; an agent
someone else transferred to it is never treated as this provider's
registration, and a wallet holding only such agents stops instead of minting
a second identity beside them. Re-run with `--agent-id <id>` to register with
one of them deliberately (its `agentWallet` binding must be restored first),
or with `--mint-new-agent` to register a new agent alongside them. When the
wallet holds agents the scan cannot account for within
`--scan-blocks` (default 500,000 blocks), or several minted to it, it stops
without sending anything. It also refuses to mint while any transaction from
the wallet is not yet mined, and it signs a mint at the nonce it read with the
zero balance, so an earlier registration and a new one can never both be
mined. Re-run with `--agent-id <id>`; the id is verified with `ownerOf`
against the provider wallet. `npm run daski:register` always pins the helper
to `PROVIDER_AGENT_ID`, refuses a different `--agent-id`, and never searches
for or mints an agent; run the helper directly to find or mint one. Never
mint a replacement to get past this message.

### Identity helper stops after an unconfirmed send

Every transaction the helper sends is signed at one nonce read before the
first attempt, so retrying a send whose answer was lost repeats that
transaction and never signs a second one (a second mint or listing fee). When
the retries are refused and the nonce is already used, it stops with `may
already have been sent at nonce <n>`. Wait until the wallet's pending
transactions are mined and run it again; steps already on chain are skipped.

### Identity helper reports no `agentWallet`

The canonical registry binds the registering wallet in `register()`, and the
helper only verifies that binding. It no longer calls `walletRotationNonce` or
the former `setAgentWallet` consent flow, which the registry does not expose.
The binding is checked before anything is written for the agent, so an agent
transferred into the wallet, whose binding the registry cleared, stops here
before its URI is rewritten. An agent with no bound wallet is a separate,
reviewed recovery; the message names any transaction the run already sent.

### RPC is reachable but reports the wrong chain

Use `--live` to confirm the configured RPC's `eth_chainId`. Testnet requires
Base Sepolia 84532; Mainnet requires Base 8453. Do not mix fallback RPCs from
different chains.

### Testnet transaction lacks funds or finality

Fund only the dedicated Base Sepolia wallet with bounded Testnet assets. Verify
the canonical Testnet USDC and wait for configured confirmations. Do not reduce
finality to make a slow or reorganized transaction appear complete.

### Boot fails during service registration reconciliation

Boot verifies or registers every active service on the ServiceRegistry before
it listens. The 45-second reconcile budget covers chain reads, the signer
lease and local writes; it pauses while a transaction the cycle broadcast is
awaited, and each receipt wait is bounded by the configured confirmations at
Base's block time plus a margin. A first boot that must register several
services therefore fits, while a hung read or lease still fails boot with an
explicit `service registration reconcile exceeded 45000ms` error. A
registration or URI update this provider already journaled, also one another
replica journaled while this one waited for the signer lease, is resumed
until its effect is final and never signed a second time. Resuming runs one
pass of the nonce-gap recovery, which boot needs because the provider-write
reconciler starts only after the gate, so a write stuck at its nonce
(underpriced or dropped) is fee-replaced rather than awaited on every boot.
A journaled write is marked settled once its receipt is final, or replaced
once another transaction used its nonce at the finalized depth; a new write is
signed only then. A broadcast refused as `service already registered`, or a
duplicate that reverted because another replica registered first, is adopted
only after the entry reaches the finalized depth and its identity is verified
there. An abandoned cycle persists and broadcasts nothing, and can never mark
a later, failed reconciliation healthy.

## Gateway registration recovery

Re-running `npm run daski:register` is convergent. Each run reads the local
registration record and the gateway's live view of the same registration, then
resumes where the previous run stopped. A record is replaced by a new signed
intent only for a first admission, a changed card of an already promoted
registration, an activation that a changed rail policy or payee left
unpromotable, a registration the gateway ended (`REJECTED` or `SUPERSEDED`)
or no longer knows (`404 REGISTRATION_NOT_FOUND`, for example after its
records were reset), or an intent the gateway never prepared. While the
gateway holds a registration as pending, or as active and promotable, its
persisted intent, preparation, splitter writes and accepted evidence are
kept.

Concurrent runs for one service are safe. Every write to the local record, and
every splitter deployment claim, is fenced on the intent the run planned
under; a run whose intent another run replaced writes and broadcasts nothing
and stops with `another registration run replaced the gateway record`. A
preparation and its splitter rows are stored in one transaction, and a
continued registration restores any splitter row an older record lacks before
it deploys or confirms splitters.

Pausing or resuming a skill never blocks a registration in progress. Skill
availability is mutable card state outside listing identity, and the gateway
keeps the value it prepared with, so only a preparation the gateway made for
the current request is checked against the card's availability.

### Forecast a run first

```bash
npm run daski:register -- --gateway https://<daski-gateway> --check-only
```

The forecast performs the same chain, card, database and gateway reads and
the same recovery decision, verification, promotion cross-check and
deployment-evidence resolution as a run, then prints one JSON line per active
service. It runs no migration, identity helper or ServiceRegistry bootstrap,
opens only read-only database sessions, refuses any gateway request other than
`GET` before it is sent, and signs or broadcasts nothing. It exits non-zero when any service is `BLOCKED`
or a promotion would fail.

| State | Meaning |
| --- | --- |
| `ACTIVE` | Registered and unchanged; a run does nothing. |
| `RESUME` | The gateway activated the registration; a run promotes it. `crossCheck` says whether the exact-set check passes, and `evidence` whether each new paid listing's journaled splitter deployment and its activation checkpoint resolve as the run resolves them. |
| `IN_PROGRESS` | A pending registration continues under its persisted intent; `action` names the evidence step (`replay-accepted-evidence`, `refresh-unaccepted-evidence`, `resubmit-unaccepted-evidence`, `confirm-splitters-and-submit-evidence`), or `post-persisted-intent` for a signed intent the gateway never answered; its `detail` says when that intent binds a previous card, rail policy or payee. |
| `RE-REGISTER` | A run signs a new intent; `changedSkills` lists skills whose contract differs from their promoted head. |
| `BLOCKED` | A run would refuse; `action` and `detail` name the reason. |

A line with `serviceUriHeal: true` belongs to a service whose finalized
ServiceRegistry URI is stale: a run's ServiceRegistry bootstrap rewrites it
before gateway registration, so the forecast is evaluated as if it had. A run
drives gateway registration with the service rows that bootstrap leaves, so a
service it registers on chain is admitted in the same run.

### Activation evidence

The gateway accepts evidence once and then honors only an exact replay of that
envelope, also after it expires. In `EVIDENCE_PENDING` the provider replays the
persisted envelope unchanged and never re-signs, refreshes or overwrites it,
including from `ATTENTION`. While the gateway still reports `PREPARED`, no
evidence was accepted: an expired persisted envelope, or one refused once as
`EVIDENCE_AUTH_INVALID`, is re-signed over the same registration, preparation
and original splitter transaction hashes and persisted before it is posted.
Recovery never redeploys or re-signs a splitter transaction while it can still
be mined; a journaled write whose send was not confirmed is resent with its
original signed bytes, and a resend the node refuses because it already has or
mined the transaction is left to the receipt wait. Only a journaled deployment
that another transaction displaced (it has no receipt while the wallet's
finalized nonce is past its own) is recorded as replaced (`nonce_consumed`)
and deployed afresh.

Activation polling defaults to every 20 seconds, and a gateway `429` answer is
retried up to four times, after the `Retry-After` the gateway names or else a
bounded exponential backoff, never more than two minutes apart. See
[Configuration](configuration.md#provider-wallet-and-registration).

### Registration in `ATTENTION`

The record's `last_error_code` says why a run stopped. Diagnostics name
skills, listing ids, commitment fields and public hashes only, never a signed
body or secret.

| Code | Next run |
| --- | --- |
| `runtime_commitment_mismatch` | The gateway activated, but its reported runtime commitments differ from the local resolution; the error names each listing with the expected and reported hash. While the gateway still reports `ACTIVE`, a run resumes promotion with the persisted intent and signs or broadcasts nothing. A repeated mismatch needs Daski review. |
| `reused_listing_drift` | A listing the gateway reused no longer reproduces its admitted commitment (the error names the differing fields), or it is a free listing without a control profile and no promoted head exists for it. This is identity drift and is refused; do not edit catalog rows. |
| `prepared_registration_drift`, `gateway_registration_rejected`, `gateway_registration_superseded` | The gateway ended the registration; a run starts a new intent and logs the restart. |
| `gateway_registration_not_found` | The gateway holds no registration under the persisted id; nothing is pending there, so a run starts a new intent and logs the restart. |
| `intent_expired_before_prepare`, `intent_superseded_before_prepare` | The gateway refused the persisted intent as expired, or as bound to a card, rail policy or payee the provider no longer serves. It checks a replay first, so it never prepared that intent; a run signs a new one, within a bounded attempt budget. |
| `activated_registration_stale` | The gateway activated the registration, but the rail policy or the provider payee changed before it was promoted, so it can never be promoted. A run signs a new intent; the gateway prepares a superseding registration that reuses no listing, and the restart is logged. |
| `rail_policy_changed_during_prepare`, `payee_changed_during_registration`, `prepared_registration_changed` | The pending registration no longer matches the gateway's policy, the provider payee or the preparation this provider verified and persisted (also when the gateway answers its activation with another preparation, which is never promoted). It cannot continue; restore the previous payee, or ask Daski to end it. |

A signed intent the gateway never answered is posted again under its
idempotency key before anything replaces it, also after the card, rail policy
or payee changed, because only the gateway's answer says whether it prepared
that intent. If it did, the run keeps the intent and stops with
`card_changed_during_registration`, `rail_policy_changed_during_prepare` or
`payee_changed_during_registration`, naming the registration the gateway holds
and its state.

A run also stops without changing state when the served card changed while a
registration is pending (`card_changed_during_registration`) or activated but
unpromoted (`activated_registration_unpromoted`; publish the registered card
again, let the run promote it, then deploy the change), when the gateway holds
accepted evidence this provider never persisted
(`accepted_evidence_not_persisted`), or when the gateway answers a registration
admitted under an intent this provider did not persist. Report these to Daski
rather than deleting local records.

## Service, API, and MCP integration

### Service folder is not registered

Add exactly one import/entry in `src/providerServices.ts`. Do not import the
service from core or another service. Remove incomplete copied folders before
Testnet or keep them outside `src/services` while drafting.

### Quote refused with `quote_rejected` or `quote_unavailable`

Read the `reason`. `request_invalid` carries `fieldErrors` from the published
schema, the service `quote()`, or `requestReadiness`; fix the request.
`envelope`, `envelope_lifetime` and `signature` mean the gateway envelope does
not match this provider's environment, chain, audience, signer or clock;
compare the signed artifacts and host time instead of loosening checks.
`price` on a fixed listing means the service quoted a different amount than
the admitted listing: re-register the changed contract. `service_unavailable`
(sales paused or the service failed), `capacity` (open paid work for this
listing version fills `maxOpenOrders`) and `readiness_unavailable` clear on
their own once the condition ends.

### New work answers unavailable during a service outage

While a service's readiness invariants fail, its new work waits instead of
running into the outage: buyer input answers `503 lifecycle_unavailable`
without consuming the buyer's authorization, a wallet action or destructive
confirmation answers `PROVIDER_ASSET_QUERY_UNAVAILABLE` before anything is
claimed, and a free skill call answers JSON-RPC `-32113` with
`recoverable: true`. Retries succeed once the invariant passes; reads,
status, support, cancellation and action recovery keep answering
meanwhile. Fix the failing invariant, which the `Readiness transitioned`
log line names under `serviceInvariantFailures`, rather than bypassing it.
A screened service the active screening policy does not name is an
exception: it is off sale on its own (its quotes and intake answer
`503 service_unavailable` and its new work waits), the other services keep
selling, and it appears neither in `/health/ready` nor in the
`Readiness transitioned` log. The boot log warns `Screening policy has no
service binding; the service stays off sale` with its slug. Add its binding
to the policy to put it on sale.

### Dispatch refused with `dispatch_rejected`

Nothing was admitted; the gateway sends a fresh envelope for the paid order.
`503 ... "service_unavailable"` means a declared service readiness invariant
is failing and clears once the product recovers. `quote_window` means the
forwarded quote is not the one the signed dispatch binds or names a provider
quote this database never persisted (for example after restoring an older
backup or pointing two deployments at different databases), or that the
gateway signed this first dispatch more than 30 days after its quote's
`validBefore`, which the protocol rules out; `price` means a persisted quote
does not bind this order. Compare the gateway order with the
`standard_provider_quotes` row instead of loosening the check.

### Admission stops with `retained_servicing_gap`

The running build cannot serve something the database still owes. Run
`npm run compatibility:check` (`node dist/checkCompatibility.js` in the image)
for the full read-only report; each gap names its kind and target:
`handler` (declare the earlier contract in the skill's `previousContracts`),
`signing_key` (add the earlier wallet's key to
`PROVIDER_RETAINED_WALLET_PRIVATE_KEYS`), `control_profile` (add the earlier
control-profile hash to `STANDARD_RAIL_RETAINED_CONTROL_PROFILE_HASHES`),
`unreadable_contract`, `action_definition` or `action_handler`. A version stops needing its handler
once it is retired with the gateway's receipt, or once it is superseded,
owes no work and each of its provider quotes has lapsed (31 days after the
quote's `validBefore`, when no first dispatch can arrive for it any more);
it needs its key for as long as its orders can be read. The servicing
monitor polls the catalog's activation revision every minute: it re-reads
the heads and rechecks on the first poll after a catalog write and once
more on the next one (the revision can move before its promotion commits),
and every ten minutes otherwise.

### A delayed dispatch of an earlier listing version is refused

An order is dispatched under the listing version it was sold under, even
after a new contract version superseded it. `503 ... "service_unavailable"`
for such an order means this build cannot serve that version: the skill no
longer declares the earlier contract in `previousContracts`, or the version
names an earlier agent wallet whose key is not in
`PROVIDER_RETAINED_WALLET_PRIVATE_KEYS`. The gateway keeps retrying with a
fresh envelope; deploy a build that retains the handler or key. Never point
the order at the current contract or re-sign it with the current key.
`409 ... "outcome_policy"` for an earlier version means it was retired, no
longer materializes under the deployment's rail policy, or was sold under a
control profile this deployment no longer retains (the dispatch carries the
profile its checkout committed; see `STANDARD_RAIL_RETAINED_CONTROL_PROFILE_HASHES`).

### Retirement is blocked

`gatewayEvidence` means a paid version has no verified
`GatewayContractRetirementV1` receipt: an expired provider quote may already
have been paid and still be owed its first dispatch for up to 30 days, so
only the gateway can end that obligation sooner. Ask Daski to retire the
exact listing version and pass the receipt with `--gateway-receipt`. `currentHead` means the version is
still sold; retire the whole service or promote its successor first. Every
other count (`pendingTasks`, `durableJobs`, `supplierOperations`,
`openReviews`, `pendingReputation`, `unresolvedLifecycleActions`,
`unexpiredQuotes`) is local work that must finish first; nothing is written
while any remains. A retired version's orders stay readable and signed with
their own key; a new order or quote for it is refused by the database.

### Dispatch answers an empty 503

This is deliberate: the provider either holds a claim for the order under a
different envelope, could not prove whether its admission committed, or
admitted the order but could not sign the answer. The gateway then polls
`/dispatch/status` with the original dispatch hash instead of sending a new
envelope. Check the logs for `Standard dispatch answered ambiguously` and the
`changed_dispatch_replay` security incident. Never convert this into a JSON
error: the gateway would treat it as a refusal and re-dispatch admitted work.

### Dispatch status answers `outcome_policy`, `dispatch_conflict`, or `admission_in_progress`

`404 ... "outcome_policy"` is the provider's proof that it holds no claim for
the order; after the original envelope's `validBefore` plus 60 seconds the
gateway may send a new envelope. `409 ... "dispatch_conflict"` means a claim
exists for a different dispatch hash: reconcile the gateway order with the
claim the provider holds rather than re-dispatching. `503 ...
"admission_in_progress"` and `"unavailable"` clear on retry.

### A lifecycle action is refused

`401 lifecycle_rejected` is an authentication or binding failure and carries
no detail by design: check the gateway lifecycle signer, environment, chain and
provider audience, and that the payer and order match the provider's task.
`409 unsupported_action` changed nothing (for example cancelling a terminal
order, or input while the order is not waiting for it). `409 action_conflict`
means the action's identity, such as a support `requestId`, already bound
different content. `409 artifact_unavailable` means the order is not
completed or its deliverable bytes are not retained. `503 lifecycle_unavailable`
is retryable and claims nothing about an earlier attempt; a payer-signed retry
needs a fresh authorization.

### A support request stays open

Each accepted support request opens or joins the order's
`standard_order_support` Review. Record the disposition with the
`resolve_order_support` review action; the order's `operations.support` then
reports `closed` under a higher revision. A support `requestId` reused with a
different message is refused as `action_conflict`: the buyer needs a new
`requestId` for a new message.

### A terminal order answers `dispatch_status_unavailable` or `lifecycle_unavailable`

The order became terminal before frozen terminal results existed, recorded
evidence contradicts its identity, or its deliverables have no canonical JSON
form (next section). List these rows with
`GET /admin/standard-rail/terminal-results/unresolved` (bearer `ADMIN_TOKEN`);
each carries a stable diagnostic. For a row from an earlier release, obtain
the terminal attestation the gateway retained for the order (or its
statement that it retained none) through the gateway migration handoff and
record it with `POST /admin/standard-rail/terminal-results/<taskId>/evidence`.
Never insert a frozen row by hand or re-hash current events: the gateway
rejects any terminal identity other than the one it stored first.

### A terminal order with noncanonical deliverables stays unanswered

A `noncanonical_terminal_result` security incident names an order whose
service returned a deliverable with no canonical JSON form: an artifact key
such as `__proto__`, `constructor` or `prototype`, a broken surrogate pair, or
nesting deeper than 64 levels. The order still reached its terminal state, but
no terminal identity could be frozen, so this provider never signed one and
answers its status and artifact reads as retryably unavailable. That is
deliberate, and there is no provider-side repair that would not invent
evidence:

1. Fix the service so it never returns such a deliverable, and add a
   regression test with the offending shape.
2. Do not edit the order's events, rewrite its deliverable or insert a frozen
   row: any identity computed now would be signed as evidence the order never
   had. Recording the gateway's no-identity statement with `kind: "unobserved"`
   keeps the audit trail but cannot freeze it either; the row then shows
   `legacy_projection_noncanonical`.
3. Leave the order to the gateway's own fulfillment-deadline handling and
   resolve the buyer's outcome through Daski support; recovery after a
   provider-terminal paid order is not part of this release.

The row stays listed as unresolved, and every other order stays serviceable.

### A paid task stays `working` with `standard_reconciliation_required`

The service's `execute` threw without proving the order failed (an
ambiguous supplier outcome, a timeout or abort, an infrastructure failure, a
supplier's temporary or provider-side refusal, or an unrecognized error such
as a response that could not be parsed), or the process died during the call
and the paid-fulfillment worker found no persisted answer. The provider
deliberately did not sign a failure: the supplier may have acted. Only the
service's own failed result, a supplier's typed rejection or the admitted
cost ceiling's refusal fails a started order.
Reconcile authoritative supplier state through the service's journal
(`supplier_operations`) before completing or failing the task; never repeat
the purchase blindly.

### `stuck_standard_task` or `overdue_standard_task` incidents

`stuck_standard_task` means an admitted order nobody started for 10
minutes, or a `working` task without progress for 15 minutes that no
healthy service poller claims through `operations.waitSupervision`. It
resolves itself when the task progresses, finishes or is claimed by a
healthy poller, and reopens if the task stalls again. Check the service's
poller heartbeat first: a supervised wait whose poller died is reported
exactly like a stall. `overdue_standard_task` means the order outlived the
fulfillment duration it was sold with; the claim keeps
`fulfillment_overdue_at` and the order stays open, so a late result is still
delivered. The gateway may report its own deadline failure meanwhile;
neither side refunds automatically.

### An admitted order stays `submitted`

Its admitting request ended before the order started. The order's
`standard-paid-fulfillment` job resumes it once the request's 300-second
lease expires, or 30 seconds after an attempt failed on the database. Check
that the worker is healthy (`/health/ready`), that the job is not dead
lettered, and that a replica's build can run the order's admitted contract:
a job naming an executable definition no build retains is never claimed.
The worker also waits while the service's readiness invariants fail, while
a buyer's cancellation of the order is unresolved (an uncertain cancellation
stays claimed until a later cancel attempt reconciles it), and while a fault
before the start decides nothing: a dependency, resolver, certificate or
database outage met by the asset lookup, a service hook or the pre-execute
consult. Such a wait spends none of the job's attempts and is logged once
per change of fault (`Paid fulfillment waits on a fault that decides
nothing`); an order an earlier release admitted without a recorded
fulfillment duration keeps the attempt budget and dead-letters for an
operator to requeue instead. Once the order's admitted fulfillment duration
passed with nothing started, it fails as never started
(`standard_fulfillment_expired`); work that did start is never failed by
that deadline.

### Quote succeeds but execute rejects input

Quote and execute must call the same deterministic validation. Keep validation
in one service module and test exact Unicode code-point boundaries,
normalization, and conditional requirements.

### API authentication fails

Check the service's environment selection and secret source without printing
the token. Confirm Testnet uses the sandbox credential and exact reviewed API
origin. Validate only safe status/error classes; do not expose response bodies.

### MCP tool cannot be found

The client must use an explicit allowlist of reviewed tool names. Confirm the
product server version and mapping in code. Do not fall back to whatever tool
name the buyer requests or dynamically execute the server's advertised list.

### Upstream response schema changed

Fail closed, park/review active work as appropriate, and update the service
client, validation, docs, and tests together. Do not accept an unknown response
shape into artifacts or lifecycle state.

### External call timed out after a mutation

Treat the result as ambiguous. Keep the journal entry and stable idempotency
key, then query authoritative product state. Do not blindly retry, refund,
complete, or fail the task until the mutation is reconciled.

### Worker readiness is stale

Check the declared worker id, durable job queue, leases, heartbeat age,
dead-letter/review state, and product dependency. Restarting a process must
resume the same job; it must not repeat the original supplier mutation.

The provider-write reconciler runs on every replica behind one cycle lease. A
lease held by another replica's live session counts as a healthy cycle, so a
rolling deploy stays ready, and ticks are jittered so replicas cannot
phase-lock. A lease observed busy for more than five minutes is treated as a
stuck peer and its worker reported stale (servicing degraded, new sales
stopped), as are a failed cycle and active nonce-gap recovery. A busy lease
never clears a failure or nonce gap this replica saw in its own last cycle;
only its own next clear cycle does. A replica whose own cycle has run for more
than five minutes reports its worker stale as well, so the replica holding a
stuck lease is never the last one left admitting.

## HTTP, proxy, and health behavior

### `/health/live` passes but `/health/ready` fails

`/health/ready` answers 503 only when persisted reads cannot be served: the
database is unreachable (`database_unavailable`) or was migrated by a newer
build whose minimum runtime epoch this one does not support
(`schema_epoch_unsupported`). Restore the database or deploy the newer build;
do not configure the load balancer against liveness.

### `/health/ready` is 200 but new quotes are refused

The body's `admission` part is `stopped`: new quotes answer
`503 service_unavailable` while funded dispatches, lifecycle calls and reads
continue. Its codes name why: `chain_unreachable`, `chain_stale`,
`identity_unverified`, `services_unverified`, `registration_unverified`,
`service_catalog_unavailable`, `live_mode_invariant`, `service_invariant`, or
a servicing code (`worker_stale`, `retained_servicing_gap`). The provider log
names the failing gate, stale worker or service invariant once per
transition. A required worker of a paused service stays required while that
service still owes work. A multi-replica deployment that should route new
sales only to admitting replicas can point that route's health check at
`/health/admission`.

### Client IP, rate limit, or SIWE domain is wrong behind a proxy

Set the exact trusted hop count and narrow proxy CIDRs for the actual platform.
Confirm it strips untrusted forwarded headers at the edge. Do not trust all
proxies or use broad CIDRs as a convenience. Behind a Cloudflare edge, whose
forwarding chain a caller can start, use `EDGE_SECRET` instead of a hop count:
the edge adds the secret, the provider refuses requests without it
(`403 edge_required`), and takes the client from `CF-Connecting-IP`. A
`400 edge_client_address_missing` means the edge rule forwards the secret but
not the client address.

### Standard-rail request answers `invalid_json`, `413`, or `415`

The standard rail accepts only bounded, uncompressed `application/json` in
strict UTF-8 without duplicate or prototype-named keys. A proxy or test client
that compresses request bodies, rewrites the media type, or re-serializes JSON
with duplicated fields is refused before any handler runs. Send the gateway's
bytes unchanged; do not relax the parser.

### Public provider fails the live doctor probe

Confirm DNS, TLS certificate, public path routing, `BASE_URL`, container port,
and the process's liveness. A health proxy must not rewrite the signed public
origin or bypass readiness for normal traffic.

## Mainnet

### Mainnet refuses the dummy

This is permanent by design. Replace/remove `src/services/dummy`, its outcome,
offline-only integration, and any dummy docs before the production release.

### All technical checks pass but Mainnet is still blocked

Mainnet requires explicit Daski whitelisting and coordinated release approval.
Request it through the [Daski Discord](https://discord.gg/uyeMp7Q2HW). Do not
add a local flag or infer approval from Testnet success.

## Safe support bundle

When asking Daski or your own operator team for help, provide only:

- repository commit/tag and public `DEPLOYMENT_REVISION`;
- doctor stage, stable codes, and redacted JSON output;
- Node/PostgreSQL major versions;
- public chain id, provider origin, provider agent id, and reviewed public
  contract addresses when relevant;
- service/skill/outcome/action ids;
- safe request/order identifiers approved for the support channel; and
- a concise timeline and expected/observed state.

Never provide `.env`, private keys, admin/API/webhook tokens, signed buyer
authorizations, protected payloads, customer data, supplier account material,
private policy, database dumps, or raw runtime/supplier logs.

For a suspected vulnerability, follow [SECURITY.md](../SECURITY.md) and use a
private security channel rather than normal support.
