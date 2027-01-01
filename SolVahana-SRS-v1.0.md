# SOLVAHANA
## Software Requirements Specification

**Value in motion.**

| Document control | Value |
|---|---|
| Product | SolVahana |
| Document ID | SV-SRS-001 |
| Revision | 1.0, proposed baseline |
| Date | 29 December 2026 |
| Author | Lakshitha Dananjaya (devsoniclk) |
| Proposed repository | github.com/devsoniclk/solvahana (not created) |
| Proposed licence | Apache-2.0, subject to provenance review |
| Status | Draft for owner approval; implementation not started |

This specification defines the requirements for an independent, open-source, Solana-native payment and settlement orchestration system. It is a design baseline, not a statement that any feature is implemented, certified, legally authorized or approved by MultiHopper. Requirements use SHALL for mandatory obligations; SHOULD for recommended behavior; MAY for optional behavior. Priorities: M = MVP mandatory; S = subsequent release; C = conditional on provider or regulatory approval.

## 1. Purpose, product vision and scope

SolVahana enables businesses and developers to create stablecoin invoices, authorize payments, distribute funds, track settlement and reconcile receipts using programmable Solana routes. MultiHopper is the initial provider; the system shall not require a proprietary token or custody of customer private keys. Users fund transactions from wallets they control. SolVahana manages commercial intent and accounting evidence, not a pooled customer balance.

### 1.1 Objectives

- Make business-to-business stablecoin settlement usable from a browser, an API or an approved agent workflow.
- Minimize integration complexity through a documented provider abstraction, initially using MultiHopper Solana v2 if enabled and campaign-eligible.
- Provide reliable transaction tracking, explicit fee disclosure, auditable approvals and a verifiable reconciliation record.
- Release a self-hostable open-source system under a clear licence, separately operate an optional managed service, and preserve independent deployment.
- Support demonstrably genuine customer use and auditable fee-adjusted volume; never fabricate traction or optimize for gratuitous transactions.

### 1.2 Scope boundaries

**MVP:** single-asset Solana payments, supported stablecoins subject to provider approval, invoices, payment requests, payout proposals, basic batch payouts if approved, hosted dashboard and checkout, API authentication, authorization, status and webhooks, accounting exports, devnet and mock modes, Docker self-hosting.

**Later:** policy-controlled AI treasury, recurring payments with fresh authorization, developer SDK, MCP tools, additional providers, enterprise approval capabilities, ERP connectors, reporting integrations, hosted subscription management.

**Excluded:** custody, pooled funds, private-key or mnemonic collection, lending, leverage, token issuance, anonymous or untraceable payment guarantees, privacy evasion, cross-chain bridging, permissionless agent spending, automated investment advice, bank or card integrations, trade matching and hedging. No jurisdiction is presumed enabled.

### 1.3 Stakeholders

| Stakeholder | Need | Permission boundary |
|---|---|---|
| Organization owner | Configure organization and wallet policy | Manage own tenant; no platform access |
| Finance operator | Invoice, propose payouts, reconcile | No approval of own payout where separation required |
| Approver | Approve or reject exact payout intent | Cannot alter approved data |
| Payer | Review and authorize funds from own wallet | Read only the payment request assigned to them |
| Auditor | Verify transactions, evidence and exports | Read-only, least-privilege access |
| Developer | Integrate through scoped API credentials | No customer signer access |
| Platform operator | Reliability, support, abuse response | Tenant data access only under audited support policy |
| Agent | Draft and inspect authorized requests | No spending/signing or approval authority in MVP |

## 2. Open-source provenance and licence boundary

Only the following verified public projects owned by devsoniclk may be evaluated as first-party reuse candidates. All other product code shall be written independently. Official MultiHopper and Solana documentation and independently vetted public third-party dependencies may be used as external sources. No private repositories, private histories, private assets, copied configuration, proprietary design files or credentials shall be read, cloned, referenced, modified, published or imported for this project.

| Public source | Verified public status | Proposed role | Licence finding and gate |
|---|---|---|---|
| [solana-tx-lens](https://github.com/devsoniclk/solana-tx-lens) | Public | Optional simulation and diagnostic adapter, not signing authority | Apache-2.0 in licence and package metadata; review selected files and dependencies |
| [agent-treasury-stream](https://github.com/devsoniclk/agent-treasury-stream) | Public | Future budget models, not actual custody or settlement | Apache-2.0 licence file conflicts with MIT package metadata; no reuse until owner clarifies and resolves licensing |
| [agent-intent-settlement](https://github.com/devsoniclk/agent-intent-settlement) | Public | Future intent abstraction; no trading or hedging in MVP | Apache-2.0 stated; inspect actual licence and implementation before use |
| [receipts](https://github.com/devsoniclk/receipts) | Public | Independent verification of integration and acceptance tests | MIT stated in README; confirm licence and pin revision before importing |
| [railyard](https://github.com/devsoniclk/railyard) | Public | Optional approval-state rules or independent workflow verification | MIT stated in README; confirm licence and pin revision before importing |

**Requirements:** maintain THIRD_PARTY_NOTICES.md, SPDX-compatible dependency inventory, exact commit hashes for reused code, licence text and copyright notices; document whether each component is imported, invoked or only referenced. Preserve required notices. Prefer independently implemented core interfaces over unverified code. Run a provenance and secret scan before initial public commit. Do not create or alter any GitHub repository as part of this specification.

## 3. Product architecture

The proposed MVP is a modular TypeScript monorepo with a web dashboard, hosted checkout, stateless REST API, durable PostgreSQL storage and a background worker. Python tools from the public repository portfolio may run as isolated, optional diagnostic or verification processes. No private wallet code is necessary. Payers use compatible external Solana wallets or authorized custody platforms where the provider permits them.

```mermaid
flowchart TD
    A[Business dashboard / API client] --> B[Authentication and tenant authorization]
    B --> C[Invoice and payout orchestration]
    C --> D[Policy and approval engine]
    D --> E[Provider interface]
    E --> F[MultiHopper Solana v2 adapter]
    F --> G[Provider route and payment instructions]
    G --> H[Customer-controlled wallet]
    H --> I[Solana network]
    I --> J[Provider status / blockchain evidence]
    J --> K[Webhook inbox and reconciliation worker]
    K --> L[(PostgreSQL settlement ledger)]
    C --> L
    L --> M[Receipts and accounting exports]
    N[Optional public verification tools] -.-> K
```

### 3.1 Components

| Component | Responsibility |
|---|---|
| Dashboard | Organization settings, invoices, payments, payout proposals, approvals, transactions and exports |
| Checkout | Read-only payment details, expiry, fee breakdown, verified payer/refund inputs, external wallet interaction and status |
| REST API | Scoped identity, schema validation, tenant authorization, idempotent orchestration |
| Provider adapter | Create, read, list and normalize transfers; explicit feature flags; no signing keys |
| Policy service | Tenant limits, beneficiary allowlist, approval requirements, emergency creation freeze |
| Reconciliation worker | Poll and process provider events, compare chain evidence, handle anomalies and retries |
| Database | Durable business intents, provider transfers, approvals, fee ledger and events |
| Optional diagnostics | Read-only simulation and validation; never authorize or initiate funds |
| Observability | Redacted logs, health checks, metrics, alerts and audit export |

### 3.2 Technology decisions (proposed)

- Node.js LTS, TypeScript strict mode; React/Next.js for dashboard and checkout.
- PostgreSQL with migrations, transactional outbox/inbox and database uniqueness constraints; no in-memory production ledger.
- OpenAPI 3.1 for application contracts; schema-validated inputs; stable API versioning.
- Docker Compose development and self-hosting setup. Managed deployment may use any vetted hosting service.
- CI: lint, typecheck, unit, integration, adversarial contract tests, dependency audit, licence/secret scanning and build reproducibility.
- Mainnet disabled by default. Environments must differ in database, API keys, RPC configuration, webhook endpoints and deployment flags.

## 4. Functional requirements

Each row is a uniquely identified, testable requirement; priorities M/S/C defined on the cover. Acceptance criteria are the minimum observable conditions for completion.

### 4.1 Identity, organization and authorization

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| FR-001 | M | Create and manage organizations and memberships. | A user can create a tenant; all records carry tenant ID. |
| FR-002 | M | Authenticate users using verified sessions. | Expired, revoked, forged or missing sessions reject protected operations. |
| FR-003 | M | Enforce role-based authorization server-side, default deny. | Operator cannot perform auditor/admin-only actions; cross-tenant IDs return no data. |
| FR-004 | M | Issue scoped API keys, show secret once, store only a protected verifier. | Revocation immediately prevents use; keys cannot access unauthorized tenants/actions. |
| FR-005 | M | Register wallet public addresses, chain and label without private material. | Invalid or unsupported addresses rejected; database has no private-key fields. |
| FR-006 | M | Require verified immutable beneficiary and refund details before payment creation. | Changing approved details forces a new authorization and new intent. |

### 4.2 Invoices and checkout

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| FR-010 | M | Create invoices with unique reference, amount, mint, destination, expiry and optional business description. | Valid input creates draft; nonpositive or nonintegral atomic amount rejected. |
| FR-011 | M | Present a payment request with unguessable access token scoped to one invoice. | Token reveals only intended checkout details; expired or revoked link cannot create funding instructions. |
| FR-012 | M | Show amount delivered, token fees, SOL fees, total debit, destination, refund address, expiry and network before funding. | Review displays authoritative provider amounts and no hidden fees. |
| FR-013 | M | Prepare payer-specific funding instructions through the provider. | Duplicate identical request returns same payment intent; changed body conflicts. |
| FR-014 | M | Permit ordinary funding from compatible external wallets. | Devnet user can fund quoted instructions; no key or seed is sent to SolVahana. |
| FR-015 | M | Show payment progress and provider deadline without asserting delivery prematurely. | Funded or processing is never displayed as delivered. |
| FR-016 | M | Manage invoice cancellation before funding; after funding use documented provider recovery logic. | Cancelled unpaid invoice cannot initiate payment; funded invoice cannot falsely claim reversal. |
| FR-017 | M | Distinguish expired, partial, duplicate and excess funding. | Test fixtures produce distinct recoverable/returned records; no automatic second payment. |

### 4.3 Payouts and treasury

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| FR-020 | M | Create payout proposals with beneficiary, purpose, currency and amount. | Proposal has immutable revision, unique reference and creator. |
| FR-021 | M | Apply per-payment and cumulative limits and beneficiary policy. | Exceeded limit, frozen tenant or denied recipient blocks new execution. |
| FR-022 | M | Bind approvals to exact revision, currency, recipient, amount, fees ceiling and expiry. | Change invalidates prior approval; proposer cannot self-approve when configured. |
| FR-023 | C | Create multi-recipient payouts within confirmed provider and product limits. | Atomic sum equals total, each recipient validated, over-limit batch rejected. |
| FR-024 | M | Require payer authorization external to application before funds move. | No server key or internal approval alone can sign or fund a transfer. |
| FR-025 | M | Emergency stop prevents new payment initiation while monitoring existing funded transfers. | Freeze blocks creation/funding instructions; reconciliation continues; outstanding routes not falsely cancelled. |
| FR-026 | S | Recurring payout schedules create drafts requiring fresh authorization. | A scheduled job cannot transfer funds without required approvals and wallet action. |
| FR-027 | S | Introduce agent budget limits and safe tools to draft payments and inspect status. | Tool cannot bypass policy, approval or wallet authorization. |

### 4.4 Settlement provider and reliability

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| FR-030 | M | Expose provider-agnostic create, get, list and capability interfaces. | Fake adapter and MultiHopper adapter pass common contract tests. |
| FR-031 | C | Use approved Solana v2 endpoints if supported in current deployment. | Devnet integration confirmed using correct API environment and test key. |
| FR-032 | M | Use durable idempotency key per logical mutation; compare request fingerprint. | Replays return prior result; mismatched body fails; unknown outcome reconciled before retry. |
| FR-033 | M | Bound retries, handle rate limits, classify validation and provider outages. | Transient failure does not create another payment; terminal errors remain visible. |
| FR-034 | M | Maintain exact canonical payment states plus raw provider status. | Duplicate/out-of-order events never regress a delivered payment; unknown events trigger review. |
| FR-035 | M | Verify status through authenticated provider reads and independent blockchain evidence. | Invoice settled only after confirmed intended deliveries and amount/mint checks. |
| FR-036 | M | Receive authenticated provider webhooks and process durably. | Invalid signatures reject; duplicate events result in one state transition. |
| FR-037 | M | Poll pending transfers when webhook delivery fails. | Simulated lost webhook converges to verified result without paying twice. |
| FR-038 | M | Track refunds and exception outcomes independently from delivery. | Partial payout + refund is not marked fully delivered; unresolved closed state requires investigation. |
| FR-039 | M | Prohibit fallback from production to devnet or mock. | Any production configuration mismatch fails closed and alerts operator. |

### 4.5 Reporting, verification and developer experience

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| FR-040 | M | Generate transaction receipts with provider ID, reference, mint, amount, status, fees, timestamps and verifiable signatures where available. | Receipt distinguishes pending and final outcomes and includes public explorer references. |
| FR-041 | M | Export invoice, payout and fee records as CSV without secrets or unnecessary PII. | Export matches stored exact amounts and respects tenant permissions. |
| FR-042 | M | Track unique confirmed principal and eligible retained percentage fee separately. | Hops, batch recipients and retries never duplicate counted principal. |
| FR-043 | M | Separate devnet/mock analytics from mainnet and estimate from actual earned revenue. | Test transfers excluded from campaign dashboard; no revenue claim without evidence. |
| FR-044 | M | Record append-only audit events for permissions, policies, approvals and payment lifecycle. | Ordinary users cannot rewrite/delete audit history; audit excludes secrets. |
| FR-045 | M | Deliver documented REST API and example checkout flow. | Fresh developer can execute mock and devnet flow following README. |
| FR-046 | M | Provide self-hosted installation, environment examples, migrations and configuration validator. | Fresh Docker deployment launches with mock mode and no real keys. |
| FR-047 | M | Display platform status and actionable error messages. | Outage, unsupported token, expired payment, refund and unknown state are distinguishable. |
| FR-048 | S | Provide versioned SDK and read-only or proposal-only MCP integration. | Scope tests prove agent cannot execute payment or approve its own request. |

## 5. External interfaces and MultiHopper contract

Verify the published specification against the enabled environment before implementation. Do not assume that features documented on one version are available on another.

| Interface | Expected interaction |
|---|---|
| v2 create | POST /api/v2/solana/transfers; stable idempotency header; approved mint, exact amount, destination(s), verified refund address, reference and permitted scheduling |
| v2 read | GET /api/v2/solana/transfers/{transferId}; authoritative payment details, state and progress |
| v2 list | GET /api/v2/solana/transfers; scoped reconciliation; pagination bounded |
| v2 funding | Provider returns address, exact amount, optional SOL fee amount, expiry, and token account where applicable; payer uses compatible wallet |
| v2 events | solana_transfer.paid, solana_transfer.delivered, solana_transfer.refunded, solana_transfer.payment_window_closed |
| v1 fallback (separate adapter, not automatic) | Estimate/create/prepare/confirm-broadcast/status; requires bundle validation and explicitly authorized client signing; do not ship until separately tested |
| Blockchain evidence | Solana RPC read-only transaction queries, mint/destination and confirmation validation, configured cluster checks |

Documented v2 environments are https://devnet.multihopper.com/api/v2 and https://multihopper.com/api/v2. Credentials are environment-specific. The v2 flow may require both a token payment and SOL funding; wallet compatibility, off-curve program addresses and token account handling must be validated on devnet. Do not blindly send to a user-supplied intake address. Provider instructions must be authenticated, tied to the approved request and displayed before funding.

v2 documentation describes a single payment route to as many as 255 destinations, but the MVP shall cap batches to a conservative configurable maximum of 20 until support and confirmation behavior are tested. V1 and v2 differ in fee semantics and maximum recipient counts; do not reuse amount calculations across versions. V2 availability and contest attribution are approval gates.

### 5.1 Internal REST contract (proposed)

| Method and route | Purpose | Required scope |
|---|---|---|
| POST /v1/invoices | Draft invoice | invoices:write |
| GET /v1/invoices/{id} | Read invoice | invoices:read |
| POST /v1/invoices/{id}/payment-requests | Issue checkout token | invoices:write |
| GET /checkout/{token} | Minimal checkout data | Checkout capability |
| POST /checkout/{token}/payments | Initialize approved payer-specific route | Checkout capability + payer validation |
| GET /v1/payments/{id} | Payment status and receipt | payments:read |
| POST /v1/payouts | Draft payout | payouts:write |
| POST /v1/payouts/{id}/approve | Approve exact revision | payouts:approve |
| POST /v1/payouts/{id}/prepare | Create approved funding instructions | payouts:prepare |
| GET /v1/reports/volume | Verified volume and fee summary | reports:read |
| GET /v1/reports/export | Tenant-scoped accounting CSV | reports:read |
| POST /webhooks/multihopper | Provider event ingress | HMAC verification |
| GET /health, GET /ready | Liveness/readiness | Minimal public status |

All mutations requiring idempotency must reject a reused key with different request fingerprint. Return structured errors with code, safe message, correlation ID and retryability. Never include provider keys, raw signer data or unredacted stack traces.

## 6. Data requirements

Atomic token amounts use canonical unsigned decimal strings at interface boundaries and checked integer / fixed precision numeric columns at rest. SOL lamports tracked separately. Monetary display uses verified mint decimals, not token symbol alone. All timestamps use UTC, presented in user locale. Primary IDs are UUIDs; provider IDs and request fingerprints use uniqueness constraints scoped by environment and tenant as appropriate.

| Entity | Key fields and constraints |
|---|---|
| organizations | id, name, created_at, status, policy_version |
| users, memberships | user_id, organization_id, role, status; unique membership |
| api_credentials | tenant_id, key_id, hashed_verifier, scopes, expiry, revoked_at |
| wallets | tenant_id, chain, address, verified_at, status; never store key material |
| invoices | tenant_id, reference, mint, atomic_amount, recipient, expiry, revision, state; unique business reference |
| payout_proposals | tenant_id, revision, purpose, total_atomic, mint, state, policy_version |
| payout_recipients | payout_id, destination, atomic_amount, beneficiary_label; totals reconcile |
| approvals | proposal_id, revision, payload_hash, approver_id, decision, created_at, expiry; unique approver/revision |
| payment_requests | invoice_or_payout_id, token_hash, expiry, revoked_at |
| payments | environment, tenant_id, intent_id, provider, provider_transfer_id, idempotency_key, fingerprint, expected_amount, quoted_fees, state, timestamps; unique provider ID and intent mutation |
| payment_deliveries | payment_id, recipient, mint, amount, tx_signature, finality, verification_state; unique evidence record |
| payment_refunds | payment_id, amount, mint, tx_signature, refund_address, verified_at |
| webhook_inbox | provider, event identity or digest, receipt time, validation, processing result; deduplication |
| outbox | event_id, intent_id, attempt_count, next_attempt_at, processed_at |
| fee_ledger | payment_id, fee_type, atomic_amount, mint, evidence, status; avoid conflating estimates and actual receipts |
| audit_events | tenant_id, actor, action, target, timestamp, correlation_id, redacted payload hash |
| volume_evidence | payment_id, eligible_principal, retained_percentage_fee_usd, valuation_source/time, exclusion_reason |

### 6.1 Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> AwaitingApproval: Policy requires approval
    Draft --> Authorized: Policy permits creation
    AwaitingApproval --> Authorized: Approved exact revision
    AwaitingApproval --> Rejected
    Authorized --> Creating
    Creating --> AwaitingPayment: Provider instructions persisted
    Creating --> ReviewRequired: Outcome unknown
    AwaitingPayment --> Screening: Full funding detected
    AwaitingPayment --> Expired: Payment window closed
    Screening --> InTransit: Approved by provider
    Screening --> Refunding: Refused
    InTransit --> Paying
    Paying --> Delivered: All verified
    Paying --> Refunding: Partial or failed delivery
    Refunding --> Refunded: Verified refund
    Expired --> ReviewRequired: Funds unresolved
    InTransit --> ReviewRequired: Unknown or inconsistent outcome
    Paying --> ReviewRequired: Evidence unresolved
```

Store provider raw status; distinguish no-funds expiry from funded refund. "Completed" without recorded outcome is ReviewRequired, not Delivered. Final state requires independent evidence; terminal corrections are auditable compensating events, not silent status regressions. On unknown broadcast/funding outcome, reconcile before presenting a new payment action.

## 7. Nonfunctional requirements

| ID | Priority | Requirement / measurable target |
|---|---|---|
| NFR-001 | M | 100% of protected API routes have authorization tests, including cross-tenant denial. |
| NFR-002 | M | All money arithmetic exact; property tests for overflow, fractional units, rounding, batch conservation and duplicates. |
| NFR-003 | M | All provider secrets encrypted at rest via deployment secret manager; never included in build, source, UI, logs or exports. |
| NFR-004 | M | All external HTTP requests use TLS and explicit timeouts. Reject untrusted redirect to arbitrary host. |
| NFR-005 | M | Verify HMAC over exact raw webhook body with constant-time comparison and safe length checks; persist deduplication before processing. |
| NFR-006 | M | No unsigned/unauthorized spending via API; no custody or seed collection; quote changes force re-approval. |
| NFR-007 | M | No unresolved critical/high exploitable security findings at mainnet release; documented exceptions require explicit risk approval and mitigations, never override authorization/fund-safety blockers. |
| NFR-008 | M | Target p95 internal API latency <=500 ms for normal database reads under 100 requests/s in staging; report provider latency separately; measure before claiming achievement. |
| NFR-009 | M | Webhook acknowledgments target <=2 s after durable receipt, independent of provider-processing latency; retry/reconciliation tests cover outage. |
| NFR-010 | M | Background worker polls unresolved payments on configurable interval, initial target 30–60 seconds, honoring provider limits. |
| NFR-011 | M | Target 99.5% monthly managed-service availability, excluding documented external settlement delays; not a launch guarantee. |
| NFR-012 | M | Production database encrypted backups daily; target RPO <=24h and RTO <=4h, validated by restore exercise. No restored worker retries without reconciliation. |
| NFR-013 | M | Separate devnet/mainnet environments; startup refuses mismatched credentials, RPC network or feature flags. |
| NFR-014 | M | Record correlation IDs and status metrics; redact addresses where unnecessary and never log keys or authentication tokens. |
| NFR-015 | M | WCAG 2.2 AA target, keyboard navigation and meaningful status labels; never rely on color alone. Mobile-responsive checkout. |
| NFR-016 | M | Automated unit tests for all monetary arithmetic and critical state transitions; target >=85% line coverage on core modules (not a security substitute). |
| NFR-017 | M | Fresh mock-mode installation reproducible from pinned lockfiles, docker configuration and migrations. |
| NFR-018 | M | Retention schedule, export/deletion requests, minimized PII and jurisdiction-specific policy defined prior to onboarding real customers; legally required records handled separately. |
| NFR-019 | M | Provider outage must degrade to read-only/queued state; no silent replacement provider or duplicate route. |
| NFR-020 | S | Versioned public API and migration compatibility policy with documented deprecation notice. |

## 8. Security, compliance and threat model

| Risk | Required mitigation and verification |
|---|---|
| Address substitution | Validate approved destination/refund address and mint, bind approvals and payer review to exact values; reject modifications. |
| Duplicate charge | Persistent unique logical mutation, provider idempotency and chain reconciliation before retry. Test crashes after provider creation. |
| Replay or forged webhooks | Constant-time HMAC, duplicate event identity/digest, bounded payload size, re-fetch provider before material changes, timestamp checks when supported. |
| Tenant data leakage | Database tenant filters, server authorization, negative tests, restricted support access. |
| Approval bypass | Role separation, revision-bound approvals, expiry, concurrency locks, authorization under transaction. |
| Malicious wallet instructions | Trusted provider host and schema; show all debits and recipient/refund details; wallet user authorizes; never pass keys to backend. |
| False paid state | Distinguish paid from delivered; validate independent Solana evidence and all recipient totals; divergence opens review case. |
| Provider or chain outage | Durable event inbox, bounded backoff, status polling, manual recovery runbook, no automatic resend. |
| Token impersonation | Mint allowlist with verified decimals and program, not symbol; refuse unsupported extensions. |
| Agent misuse | No autonomous signing, fresh authorization, caps and controlled tool scopes; emergency stop for new requests. |
| Data or licence leakage | Public-only provenance gate, secret scan and notice inventory; do not ingest private sources. |
| Prohibited transactions | Document genuine commercial purpose, counterparties and compliance workflow; reject circular/fabricated prize volume and suspicious usage; never bypass screening. |

Provider screening does not replace the operator's own legal, compliance and customer responsibilities. Before commercial deployment, qualified counsel must confirm launch jurisdictions, regulated activity classification, sanctions and privacy obligations, and customer/beneficiary onboarding procedures. Do not market routing as anonymity or a method to evade monitoring. No third party may be paid without an authorized purpose. Customer files must be shared privately with authorized reviewers only.

## 9. Acceptance test matrix

Mock tests always use invented values; devnet tests use test funds and authorized wallets only; production pilots require explicit approval.

| Test | Traces to | Expected result |
|---|---|---|
| AT-01 Tenant isolation / role abuse | FR-001–006; NFR-001 | Cross-tenant read/write and unauthorized approval denied. |
| AT-02 Invoice creation and expiry | FR-010–017 | Exact valid invoice; invalid mint/amount rejected; expired link cannot create new funding instructions. |
| AT-03 Full devnet payment | FR-012–015, 031, 035, 040 | Payer confirms quote; all intended deliveries reconciled; receipt available. |
| AT-04 Duplicate creation and lost response | FR-032–033, NFR-019 | Single provider transfer; no duplicate after crash or ambiguous timeout. |
| AT-05 Tampered quote/recipient | FR-006, 012, 022; NFR-006 | Mismatch blocks authorization; requote/reapprove. |
| AT-06 Forged/duplicate webhook | FR-036–037; NFR-005 | Forged event rejected; duplicates processed once; missed event recovered by poll. |
| AT-07 Out-of-order states | FR-034, 038 | Stale event cannot regress final state; unknown state flagged. |
| AT-08 Funding errors | FR-017, 038 | Partial, late, excess, double funding paths independently reconciled; no false success. |
| AT-09 Refund and screening refusal | FR-015, 038 | No paid claim; refund evidence and retained fee recorded accurately. |
| AT-10 Multi-recipient conservation | FR-023; NFR-002 | Unique recipient allocations sum exactly; partial delivery not complete. |
| AT-11 Proposal approval and freeze | FR-020–025 | Wrong role, stale revision, self-approval when prohibited and frozen new execution reject. |
| AT-12 Test/mainnet isolation | FR-039, 043; NFR-013 | Invalid environment fails startup; test data never counted. |
| AT-13 Volume/revenue accounting | FR-042–043 | Full rate, discount, refund, duplicate and batch fixtures counted according to confirmed rules. |
| AT-14 Independent chain mismatch | FR-035, 040 | Provider says delivered but wrong mint/recipient/amount or insufficient finality triggers review. |
| AT-15 Secret and supply-chain scans | NFR-003, 007, 017 | No exposed secret; licence inventory complete; dependencies pinned. |
| AT-16 Restore and failover | NFR-011–012, 019 | Restore within target; pending transfers reconciled before retry. |
| AT-17 Clean install | FR-045–046; NFR-017 | Fresh developer runs mock pipeline and tests using published instructions. |
| AT-18 Accessibility and reporting | FR-040–047; NFR-015 | Keyboard checkout, readable status, authorized exact CSV export. |
| AT-19 Load / retries | NFR-008–010 | Measured staging latency and safe bounded API retry reports. |
| AT-20 Public provenance | Section 2 | Every first-party reusable component on allowlist, commit and licence verified; no private inputs. |
| AT-21 Agent safety (later) | FR-027, 048 | Proposed payment cannot be signed, broadcast or approved through agent-only tools. |

## 10. Competition and commercial requirements

The campaign advertises a minimum of USD 100,000 qualifying production volume per product and 0.25% integration revenue on full-rate eligible volume, subject to onboarding and partner terms. Only genuine qualifying activity through the integrated product during the measurement period may be counted. Count principal once, exclude failed/refunded/free/devnet/artificial activity, and apply sponsor-confirmed discount and valuation rules.

| ID | Requirement |
|---|---|
| CR-01 | Confirm registered integration identifier, rewards wallet, partner terms and v2 campaign eligibility before generating volume. |
| CR-02 | Confirm exact campaign measurement period and deadline from sponsor; published date is 11 January 2027, not guaranteed here. |
| CR-03 | Maintain verifiable provider attribution, transfer IDs, finalized settlement evidence and genuine business purpose. |
| CR-04 | Compute qualifying fee-equivalent volume as MultiHopper retained percentage fees divided by 0.0025, subject to sponsor confirmation of what fees and valuation timestamps count. |
| CR-05 | Exclude rebates, failed/refunded/free/devnet/circular/prize-farming activity from qualifying metrics as directed; never count individual hops or recipient disbursements as extra principal. |
| CR-06 | Submit through Superteam Earn only after working integration and eligibility checks; include live URL, demo, public repo, docs, evidence, usage metrics and contact details. |
| CR-07 | Get written clarification of conflicting prize pool language and fixed versus proportional award fields. Do not promise a prize. |
| CR-08 | Confirm whether self-hosted deployments are attributed to registered integrator or independent deployments; each operator uses its own permitted key configuration. |
| CR-09 | Do not misrepresent provider partnership, certification, customer traction or open-source reuse. |

Illustrative full-fee revenue only: USD 100,000 eligible volume x 0.25% = USD 250 gross integration revenue; customer percentage fees are USD 500, excluding other quoted fees. This is not profit or guaranteed earnings. A managed subscription, support and implementation services may be commercial complements only after terms, costs and market compliance are verified.

## 11. Repository layout (proposed)

```text
solvahana/
  apps/
    dashboard/
    checkout/
  services/
    api/
    worker/
  packages/
    core/
    provider-contract/
    provider-multihopper/
    policies/
    reconciliation/
    accounting/
  integrations/
    diagnostics/         # optional public solana-tx-lens
    verification/        # optional public receipts / railyard
  db/migrations/
  tests/
    unit/
    contract/
    integration/
    e2e/
    security/
  docs/
    SRS.md
    architecture.md
    threat-model.md
    provider-setup.md
    operations.md
    campaign-evidence.md
  examples/
  .github/workflows/
  docker-compose.yml
  .env.example
  LICENSE
  THIRD_PARTY_NOTICES.md
  SECURITY.md
  CONTRIBUTING.md
  README.md
```

## 12. Implementation milestones and release gates

Timeline is an engineering estimate; no external approvals or customer volumes are guaranteed.

| Phase | Target | Exit gate |
|---|---|---|
| P0: scope and onboarding | 29–30 Dec | Product name and licence decision, public-source allowlist, sponsor v2 eligibility query, documented API contract, no mainnet access |
| P1: foundation | 30–31 Dec | Monorepo, auth, schema, migrations, mock provider, provenance CI, tests |
| P2: devnet integration | 1–3 Jan | Provider sandbox credentials, checkout, quote review, one safe complete devnet payment, verified reconciliation and receipt |
| P3: business workflows | 3–5 Jan | Payout proposals, basic approvals, audit, reporting, negative tests, deployment container |
| P4: hardening | 5–7 Jan | Acceptance tests, failure injection, dependency/security review, backup restore, documentation |
| P5: optional production pilot | 7–10 Jan | Explicit owner approval, sponsor attribution and legal/compliance gates, genuine pilot customers, reversible operational rollout |
| P6: campaign submission | Before confirmed cutoff | Verified USD 100,000 qualifying volume, credible evidence and consent, live demo, repository link; if not eligible do not claim otherwise |

P0–P3 are targeted for a 3–5 day devnet MVP, depending on access and scope; production launch must not be rushed to meet a bounty deadline.

### 12.1 Go/no-go checklist

- [ ] Owner approves product name, independent repository, licence and public-source allowlist.
- [ ] Provider confirms current v2 access, assets, refunds, fee calculation and attribution.
- [ ] Devnet end-to-end tests and negative tests pass in CI.
- [ ] Dependency, licence and secrets scans pass; unresolved material security findings block launch.
- [ ] Independent review of payment lifecycle, authorization, reconciliation and recovery completed.
- [ ] Production jurisdictions and onboarding process approved by qualified reviewer.
- [ ] Monitored rollback/freeze, reconciliation and incident response tested.
- [ ] Owner explicitly authorizes live deployment and any real financial activity.
- [ ] Qualifying volume and evidence independently verified before any prize claim.

## 13. Open decisions and assumptions

| Decision | Owner / deadline | Default until confirmed |
|---|---|---|
| SolVahana trademark, domain, repository availability | Product owner, P0 | Working name only; preliminary search not clearance |
| Apache-2.0 and reusable code notices | Product owner, P0 | No code import without review |
| Conflicting treasury-stream licence | Project owner, before future reuse | Excluded from code reuse |
| Solana v2 enabled and competition-eligible | MultiHopper, P0 | Mock/devnet only; v1 fallback separate future work |
| Supported stablecoin mints per environment | Provider + engineering, P2 | No arbitrary token support |
| Full-payment and refund wallet compatibility | Engineering + provider, P2 | No mainnet payment until tested |
| Public hosting, domain, billing | Owner, before deployment | Docker/self-hosted mock, no paid commitments |
| Country matrix / operating obligations | Qualified counsel, P5 | No production customers |
| Fee wallet, attribution and eligible volume formula | Sponsor, P5 | No assumed revenue or prize |
| Customer commitments and eligible payment window | Owner + sponsor, P5 | No fabricated traction or volume |

## 14. References

Public first-party repository references are listed in Section 2. No private repository contributes to this document.

Official external references, checked during planning 29 December 2026:

1. [MultiHopper Build & Route Challenge](https://business.multihopper.com/build-and-route/) — campaign terms and entry dates.
2. [Superteam Earn campaign listing](https://superteam.fun/earn/listing/multihopper-build-and-route-challenge-up-to-dollar50000-revenue-share-1/) — submission and eligibility; conflicting draft terms require sponsor confirmation.
3. [Solana v2 transfer API](https://dev-docs.multihopper.com/api-reference/solana-v2/overview) — single-payment workflow, statuses, fee/refund and batch behavior.
4. [MultiHopper API introduction](https://dev-docs.multihopper.com/api-reference/introduction) — credentials and idempotency.
5. [Webhook events](https://dev-docs.multihopper.com/api-reference/webhooks/events) — HMAC and lifecycle events.
6. [Pricing and revenue share](https://dev-docs.multihopper.com/concepts/pricing) — quoted fees and integration recipient arrangement.
7. [Security model](https://dev-docs.multihopper.com/concepts/security) — provider assumptions; not independent proof.
8. [Agentic integration](https://dev-docs.multihopper.com/guides/agentic-integration) — v1 client signing and complex transaction handling for future scope.

## 15. Approval

This document is proposed for review by Lakshitha Dananjaya. No repositories have been created, modified, cloned or made public as part of this SRS. No deployment, API onboarding, payment, financial transaction or paid resource has been initiated.

**End of specification.**
