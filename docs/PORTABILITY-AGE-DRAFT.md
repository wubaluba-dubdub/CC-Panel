# Age-based Portability Contract — Draft

> **DRAFT — UNREVIEWED — NOT IMPLEMENTATION-READY.**
>
> This document is a proposal for how a future portability/backup feature *might* use
> `age` encryption alongside the existing CCPX container. It is not a specification, not
> an approved change to `docs/PORTABILITY.md` or `docs/PORTABILITY-PROTOCOL-DRAFT.md`,
> and it grants no compatibility, security, or performance claim. Nothing here has been
> implemented, tested, reviewed, or deployed as part of writing it. No code, route,
> migration, or configuration was added or changed to produce this document.
>
> The `§5.7 DRAFT BLOCKER` gate in `docs/PORTABILITY.md` stands untouched by this file.
> This file neither lifts it nor implies it has been lifted.

**Label legend** — every statement below carries one of these labels:

- **FACT** — observed in a named repository file or a P22/P23 artifact, with its path
  and its limitation stated. A FACT describes what exists today; it is not a claim
  about future behaviour.
- **PROPOSAL** — a suggested design choice that no one has approved yet.
- **OPEN** — a decision that must be made by a reviewer before any slice of work starts.
- **BLOCKED** — work that cannot start until an OPEN decision is resolved and/or the
  `§5.7` gate is cleared by a reviewer.
- **VERIFIED EXPERIMENT** — a result reported by the P22 or P23 test runs, cited to
  their report. It was **not** re-run for this document; it describes those runs only.

**Evidence scope for this draft** — repository files under `CC-Panel/` plus the P22 and
P23 reports under `~/m22-prompts/`. No other milestone report is cited, no network was
used, no package was installed, no image or deployment was touched, and no test suite
was executed for this document.

---

## A. Status, scope, and limitations

- **FACT** — Baseline for this document: branch `mimo_v2.5`, HEAD
  `334a3d9f57a89a336967b47d7abbc85cb0b7e17c`, working tree clean before the file was
  added. Limitation: that is the state at authoring time and says nothing about later
  commits.
- **FACT** — The only export-shaped endpoint that exists is `GET /api/exports`, which
  lists previously exported archives under a full-session gate
  (`src/server/routes/exports.ts:128-134`). Limitation: it reads a directory; it does
  not create, encrypt, download, or import anything, and it performs no step-up
  challenge.
- **FACT** — There is no import route anywhere in `src/server/routes/` (directory
  listing: `auth`, `audit`, `bootstrap`, `exports`, `health`, `index`, `projects`,
  `secrets`, `security`, `sessions`, `settings`, `steps`, `storage`, `tasks`).
  Limitation: the import half of any portability lifecycle has no entry point today.
- **FACT** — `package.json` declares no `age` dependency
  (`package.json:17-64`). Limitation: absence in this file says nothing about what a
  future change might add; it only fixes the current baseline.
- **FACT** — `AUDIT_EVENTS` contains no `export.*` or `import.*` event name
  (`src/shared/types.ts:128-160`). Limitation: this enumerates what the type system
  admits, not what a reviewer might later approve.
- **FACT** — The encryption helper's AAD is derived from the logical secret scope, not
  from a row id: project scope is `project:<uuid>`, telegram scope is
  `secrets:telegram:bot_token`/`chat_id`, written as `secrets:<scope>:<name>`
  (`src/server/utils/crypto.ts:23-44`). Limitation: this covers the *column* encryption
  of secrets only; it says nothing about archive-level encryption.
- **FACT** — `PANEL_MASTER_KEY` is the root key for that column encryption and is never
  exported with content (`SECURITY.md`, "Key rotation"). Limitation: `SECURITY.md` also
  records that no rotation procedure exists, so key lifecycle is an unresolved
  concern for any restore story.
- **Scope note (PROPOSAL)** — This document covers the *contract* only: what an
  age-based archive would contain, how its lifecycle states would relate to existing
  guarantees, what resource budgets would apply, and in what order implementation
  could proceed after review. It explicitly does not cover implementation.

---

## B. Compatibility and contradiction matrix

**Recommended direction (PROPOSAL, single direction, pending review):** keep `age` as a
candidate **outer stream** for the archive, keep the CCPX logical payload contract as
the **inner document**, and treat every point where the two disagree as an explicit,
versioned decision — never a silent amendment to either side. Under this direction
"age-compatible" would mean *the outer encryption layer interoperates with the age
ecosystem*, which is a narrower statement than "the archive is CCPX v1" and must never
be read as the latter.

| # | Item | Existing position (path) | Age-side observation (path) | Contradiction? | Resolution path |
|---|------|--------------------------|-----------------------------|----------------|----------------|
| B1 | Container format | CCPX is a ZIP-family container with `PK` magic (`docs/PORTABILITY-PROTOCOL-DRAFT.md:42`) | age is a streaming encryptor over arbitrary bytes; it defines no container (`P22 report`, "Interop (P22)" section) | None structurally — age can wrap CCPX bytes | **PROPOSAL:** inner = CCPX candidate bytes, outer = age stream. **OPEN:** confirm nesting direction (age-inside vs CCPX-inside) is not left implicit |
| B2 | Key agreement | No passphrase or key-agreement concept in the export path; exports are stored plaintext on disk (`exports.service.ts:301-340`) | P22 exercised both scrypt (passphrase) and X25519 (recipient) (`P22 report`, header fields) | Yes — current exports have no confidentiality layer at rest | **OPEN:** which age mode (scrypt, X25519, or both) a future export uses, and who holds the credential |
| B3 | Work factor / KDF cost | Not specified anywhere in the repo | TS hard-codes a `logN > 20` guard only; Go accepts `SetMaxWorkFactor` and rejects `logN-16` when capped at 15 (`P22 report`, work-factor results) | Yes — the two implementations do not share a configurable cap | **OPEN:** one explicit work-factor budget for both sides; see §E |
| B4 | Header authenticity | N/A | P22's header-region mutation was refused by the TS implementation (`P22 report`, negative tests) | Unknown — the run only observed the TS side's refusal | **BLOCKED:** age header authentication coverage on the Go side is UNVERIFIED locally; a decision to rely on it needs its own test evidence |
| B5 | Passphrase path | N/A | P22: wrong passphrase → `AUTH_FAILURE`, 0-byte payload (`P22 report`) | None reported | **VERIFIED EXPERIMENT** for that run only; no passphrase UX exists in the product |
| B6 | Tamper behaviour before final tag | Import verifies integrity before trusting content (`docs/IMPORT.md` §3) | P22: truncated/tampered streams released authenticated prefixes (up to 4,128,768 B and 65,536 B) before failing (`P22 report`, tamper tests) | Yes — partial plaintext can be emitted before authentication completes | **OPEN:** an age-based import must not act on bytes until the stream authenticates; this is a contract requirement, not a property age provides by itself |
| B7 | Payload manifest | CCPX manifest schema + caps are unresolved (`docs/PORTABILITY-PROTOCOL-DRAFT.md` §3.6, marked BLOCKED) | age carries no manifest at all | Yes — the inner document's schema is still open | **BLOCKED:** manifest caps must be decided before any inner payload is frozen |
| B8 | Import byte budgets | Documented knobs `PANEL_IMPORT_MAX_BYTES`, `PANEL_IMPORT_MAX_UNCOMPRESSED_BYTES`, `PANEL_IMPORT_MAX_ENTRIES`, `PANEL_IMPORT_MAX_ENTRY_BYTES`, `PANEL_IMPORT_MAX_PATH_BYTES` (`docs/PORTABILITY.md` §7.2-§7.3) | None of these names appear in `src/config/env.ts`; the only related constant is `BODY_LIMIT_BYTES = 64 * 1024` for JSON bodies (`src/server/app.ts:75`) | Yes — documented budgets are not configured anywhere | **OPEN:** decide whether these knobs are added to `env.ts` or the documentation is corrected (see also `PLAN.md:313`) |
| B9 | Secret re-encryption on restore | A destination cannot decrypt a source's columns without the source key; import must re-wrap | Column AAD is scope-derived and row-id-independent (`crypto.ts:23-44`), so a restored row can be re-encrypted under the destination key without knowing source row ids; legacy v1 AAD *is* id-based and is upgraded at boot (`crypto.ts:53-57`) | Partially — v1-format rows need the boot upgrade first | **PROPOSAL:** require the v1→v2 upgrade path to have run before any export is taken; **OPEN:** confirm this precondition |
| B10 | Display name / description transfer | `docs/PORTABILITY.md` §2 says project display name and description transfer with a project | Migration `012_projects.sql` creates no such columns, and `project-metadata-collector.service.ts:14-15` records that the collector omits fields PORTABILITY §2 claims transfer | Yes — documented transfer vs schema reality | **OPEN:** either add the columns (migration + collector + contract update) or correct §2; this document does not do either |
| B11 | Git metadata (branch/HEAD/remote) | `docs/PORTABILITY.md` §2 lists branch/HEAD/remote as transferred project data | No `child_process` or git invocation exists anywhere under `src/` (verified by search) | Yes — the claimed data has no source of truth in the application | **OPEN:** decide a source (export-time metadata supplied by the operator, or drop the claim); **BLOCKED** on that decision for any export format that includes it |
| B12 | Audit events for export/import | `AUDIT_EVENTS` has no export/import names (`src/shared/types.ts:128-160`); `notification-rules.ts` matches exhaustively over that union, so any new name forces a rules update | N/A (product concern, not age-specific) | Yes — an age export/import would currently be silent in the audit log | **BLOCKED:** event names + notification rules + the audit-coverage test's expectations must be decided together |
| B13 | Export authentication strength | `GET /api/exports` runs under a full session only; no step-up (`routes/exports.ts:128-134`) | N/A | Possible — listing archives may deserve the same step-up other sensitive reads require | **OPEN:** whether a future download/export action needs step-up; not decided here |
| B14 | Interoperability evidence | N/A | P22: `filippo.io/age v1.2.1` ↔ `age-encryption@0.3.1`, both directions, 8 MiB, exact SHA-256 match (`P22 report`) | None for that pairing | **VERIFIED EXPERIMENT** (P22 run only). It does not establish product compatibility, and this document does not re-run it |

**Summary of the recommendation (PROPOSAL):** B1, B2, B9 and B14 are compatible with
the "age outside, CCPX inside" direction; B3, B4, B6, B7, B8, B10, B11 and B12 are
contradictions that must each become an explicit, reviewed decision before any code
slice in §F begins. No row above is resolved by this document.

---

## C. Payload and data contract

Everything in this section is **PROPOSAL** unless labelled otherwise, and every
sub-item marked **OPEN** blocks freezing any format.

### C.1 Envelope (PROPOSAL)

- **PROPOSAL** — An age-based export is a single age-encrypted stream whose plaintext
  is one CCPX candidate container. The age header carries the chosen mode (scrypt
  or X25519) and its parameters; the container carries everything else.
- **OPEN** — File extension and download naming. Existing plaintext exports are named
  `YYYYMMDDTHHMMSSZ-<project-uuid>.ccpx` (`exports.service.ts:528-535`); an encrypted
  variant needs a decided name (e.g. a suffix) because browsers, operators, and any
  future retention sweep will key off it.
- **OPEN** — Whether the age header may embed a filename hint. age allows it; leaking
  a project UUID or timestamp into an unauthenticated-adjacent field is a decision, not
  a default.
- **BLOCKED** — Freezing the inner container: the CCPX manifest schema and its caps
  are still unresolved (`docs/PORTABILITY-PROTOCOL-DRAFT.md` §3.6, BLOCKED). An
  envelope cannot be more definite than what it wraps.

### C.2 Logical payload (PROPOSAL, subject to the existing CCPX contract)

- **PROPOSAL** — The inner document follows the CCPX candidate contract as written,
  with these *proposed* deltas, each of which is an **OPEN** decision rather than an
  amendment:
  - secrets are carried as ciphertext-to-be-rewrapped, not as plaintext: the archive
    holds source-key ciphertext, and the destination re-encrypts under its own
    `PANEL_MASTER_KEY` using the scope-derived AAD (`crypto.ts:23-44`);
  - legacy v1-format secret rows (id-based AAD, `crypto.ts:53-57`) are excluded until
    the boot upgrade has run — **OPEN:** whether that is a precondition or a
    conversion step;
  - project display name and description are **not** claimed as transferred until
    B10 is resolved (migration `012_projects.sql` has no such columns);
  - git branch/HEAD/remote are **not** claimed as transferred until B11 is resolved
    (no git source of truth exists under `src/`).
- **OPEN** — Identity policy on restore: preserve the source project UUID or assign a
  new one? Existing import planning keys deduplication on name/URL and refuses
  existing ids unless explicitly allowed (`PROJECT_IDS_ALLOW_IMPORT_EXISTING`,
  `import-plan-foundation.ts:200-203`), which suggests id preservation is the harder
  path — but the choice is a reviewer's, not this document's.
- **OPEN** — Timestamp fidelity: which timestamps survive verbatim, which are
  re-stamped at import, and whether audit rows are recreated as history or as a
  single import event (ties to B12).

### C.3 Entry and path contract (reusing existing policy)

- **FACT** — Entry containment, component length, symlink refusal, denylist matching,
  and size budgets already exist for imports: `contain-path.ts` (4096-byte path,
  255-byte component), `import-entry-path.ts` (symlink/denylist), `import-budget.ts`
  (size budget), `import-plan-foundation.ts` (plan limits). Limitation: these run in
  the import *planning* path; none of them has been exercised against an age-decrypted
  stream because no such stream is produced by the product.
- **PROPOSAL** — An age-based import must feed decrypted bytes through exactly these
  existing checks rather than a parallel set, so that path policy has one home.
- **BLOCKED** — Until an import route exists (section A) and the budget knobs in B8
  are decided, this proposal has no code path to attach to.

### C.4 What the contract must not claim (constraint)

- **FACT** — `docs/PORTABILITY.md` §5.7 states that restore has not been demonstrated
  and that compatibility and implementation readiness are not established. Limitation:
  this draft does not and cannot soften that statement; it is reproduced here only to
  keep the constraint visible.
- **PROPOSAL** — Any future sentence of the form "age-based exports are compatible
  with X" must name the exact versions tested, the exact byte counts, and the exact
  direction — the discipline the P22 report follows — and must still be reviewed
  before it enters a specification.

---

## D. Lifecycle state machine

All states below are **PROPOSAL**. They are drawn from behaviour that already exists
(skip-default, verify-before-apply, per-entry publish atomicity) and from behaviour
that is explicitly missing (multi-entry atomicity, retention).

### D.1 Export side (PROPOSAL)

```
requested -> staging -> encrypted -> stored -> listed -> (retention: swept | kept)
```

- **FACT** — Today only the `listed` state has code: `GET /api/exports` reads
  `/data/exports` (`routes/exports.ts:144-151`). Limitation: `requested`, `staging`,
  `encrypted`, and `swept` do not exist.
- **FACT** — `/data/exports` and `/data/exports/incoming` are created at container
  start (`entrypoint.sh:73-74`). Limitation: directories existing is not a retention
  policy; no sweep or age-out code exists anywhere in `src/`.
- **OPEN** — Retention: how long an export is kept, what sweeps it, and what happens
  when the volume fills. **BLOCKED** on that decision; a naive sweep over a shared
  volume is exactly the kind of destructive default this project avoids.

### D.2 Import side (PROPOSAL)

```
received -> authenticated -> planned -> verified -> applied | skipped -> committed
                 |              \-> rejected (budget, path, plan failure)
                 \-> rejected (decryption failure: no bytes consumed)
```

- **FACT** — The existing planning path already produces `skip_existing` /
  `candidate_requires_resolution` statuses and caps total plan entries at
  100000 with per-project/target caps of 1000 (`import-plan-foundation.ts:76-80`,
  `:195-206`). Limitation: planning exists for the *existing* import concept only;
  it has never seen an age stream.
- **PROPOSAL** — `authenticated` is a hard gate: no byte of the inner container is
  parsed, planned, or written until the age stream authenticates. This follows
  directly from B6 (P22 observed authenticated prefixes released before failure) and
  is the one place where the state machine encodes a lesson from evidence rather than
  from code.
- **PROPOSAL** — `skipped` remains the default outcome for anything already present;
  skip-existing is the standing default and stays that way.
- **FACT** — Overwrite is blocked in the current contract: `docs/PORTABILITY-PROTOCOL-DRAFT.md`
  §5.2 marks overwrite as BLOCKED pending durable journal, crash-phase divergence
  handling, same-filesystem rename, WAL/fsync, and concurrency design. Limitation:
  this draft does not reopen that; overwrite stays disabled.
- **FACT** — Per-entry publish is atomic and never overwrites: P23 confirmed a partial
  plaintext file (262144 of 307200 bytes) reached staging before a final-tag failure
  and was then removed, and that publishing never overwrites an existing target
  (`P23 report`, results). Limitation: that is *per entry*, not per archive.
- **OPEN / contradiction** — Multi-entry atomicity: if an import applies 40 entries
  and fails on the 41st, the destination is mid-way. P23's evidence covers single-file
  cleanup only; there is no durable journal today. The honest contract sentence is
  "each entry publishes atomically; the set does not," which is weaker than a restore
  promise — **BLOCKED** on the same journal question that blocks overwrite
  (`PORTABILITY-PROTOCOL-DRAFT.md` §5.2).

### D.3 Failure and re-entry (PROPOSAL)

- **PROPOSAL** — Every rejection state leaves the destination exactly as it was:
  rejected decrypt → nothing read; rejected plan → nothing written; failed apply →
  staging removed (as P23 observed) and no target overwritten.
- **OPEN** — Whether a partially-applied import is resumable or must be retried from
  zero. Resume implies the durable journal of D.2; without it, "retry from zero"
  assumes the operator can identify and remove what was applied, which is not
  currently guaranteed by any code path.

---

## E. Resource and Railway budgets

Every number here is either an observed bound from evidence or a gap. Nothing is
presented as an accepted budget.

- **VERIFIED EXPERIMENT** — scrypt cost: P22 ran TS with `logN=14` and Go with
  `logN=15` (`P22 report`, test factors). Both completed. Limitation: those are test
  parameters, not production selections; the reports label them TEST ONLY.
- **FACT** — The two implementations' caps differ: Go's `SetMaxWorkFactor(15)` rejected
  a `logN=16` header in 0 ms without running the KDF, with a non-vacuous control at
  16 (`P22 report`); the TS implementation has only a hard-coded `logN > 20` guard and
  no configurable cap (`P22 report`). Limitation: no shared, configurable ceiling
  exists in either codebase today.
- **OPEN** — Work-factor budget: one explicit maximum `logN` agreed for both
  implementations, plus what a receiving side does with a header above it (refuse, as
  Go did — or accept, as TS currently would below 21). **BLOCKED** on this decision;
  it is simultaneously a memory budget (scrypt cost is attacker-controllable up to the
  cap) and a compatibility knob.
- **FACT** — Per-file caps are not resource budgets: P22's own conclusion is that a
  per-file cap says nothing about KDF memory or aggregate CPU (`P22 report`,
  limitations). Limitation: none of the byte-size knobs in B8 bounds CPU or memory.
- **OPEN** — Aggregate budgets for a restore: total uncompressed bytes, entry count,
  path bytes, and wall-clock time. The names in `docs/PORTABILITY.md` §7.2-§7.3 are a
  starting point but exist in no config file (B8); `BODY_LIMIT_BYTES` (`app.ts:75`)
  applies to JSON request bodies and would not cover a multipart or streamed upload.
- **FACT** — Concurrency: P23 established at-most-one helper process with a queue cap
  of 1 (`P23 report`), and the reports state plainly that this is not a hard memory
  bound, not a zeroization proof, and not a Railway acceptance test. Limitation: no
  bounded queue or timeout/IPC machinery exists in the product.
- **FACT** — Deployment shape: one service, one persistent volume, one replica, and
  restarts are expected (`docs/DEPLOY.md:52`, `docs/PORTABILITY-PROTOCOL-DRAFT.md` §8).
  Limitation: this is the documented assumption, not a tested one for portability;
  this document ran no deployment.
- **OPEN** — Disk headroom: an export writes a full archive under `/data/exports`; a
  restore writes staging under `/data/exports/incoming` plus the destination project
  tree. No free-space check exists (searched: none in `src/`). **BLOCKED** on deciding
  a minimum-free-space policy before any large transfer is attempted.
- **OPEN** — Streaming vs buffering: age decryption is a stream, but the CCPX inner
  document's zip structure may require central-directory access at the end; whether
  the inner payload can be processed incrementally or must be materialised first is an
  unresolved design question with direct memory consequences.

---

## F. Implementation slices (dependency-ordered)

Each slice lists what it needs before it can start. **BLOCKED** means the listed
precondition is unmet as of this draft; no slice below has been started, and this
document starts none of them.

- **S0 — Reviewer decisions (BLOCKED on review).** Resolve, as decisions, every
  **OPEN** row: B2/B3/B4/B6/B8/B10/B11/B12/B13, C.1 extension and header hint, C.2
  identity and timestamp policy, D.1 retention, D.2/D.3 journal and resume, E
  work-factor/aggregate/disk budgets. Nothing else may proceed first; this is the
  slice that turns OPEN into decided.
- **S1 — Gate handling (BLOCKED on S0 and on reviewer action).** Only after approval
  may `docs/PORTABILITY.md` §5.7 be revisited, and only by the reviewer's process.
  This document does not touch it.
- **S2 — Envelope specification (BLOCKED on S0, and on §3.6 manifest caps).** Freeze
  the outer name, header rules, mode selection, and the inner container version. Output
  is a reviewed spec amendment, not code.
- **S3 — Dependency and configuration (BLOCKED on S2).** Add an age implementation and
  the config knobs decided in B8 and E (work factor, byte/entry/time budgets) to
  `env.ts`, with tests. Precondition: exact dependency choice and version pinned by
  review; nothing is installed by this draft.
- **S4 — Export path (BLOCKED on S3 and on D.1 retention).** A route that builds a
  CCPX candidate, encrypts it to `/data/exports`, records an audit event (B12), and
  respects the retention policy. Precondition: audit event names exist and the
  download/export authentication level (B13) is decided.
- **S5 — Import path (BLOCKED on S3, S4, and D.2).** A route that authenticates
  before parsing, runs the existing plan/verify/apply pipeline with skip-default,
  re-wraps secrets under the destination key, and never overwrites. Precondition: the
  journal question (D.2) is at least answered for the non-overwrite case, and the
  route is added to `EXPECTED_ROUTE_TREE` in `tests/integration/secret-leak.test.ts`
  in the same change, per that file's standing rule.
- **S6 — Audit and notification wiring (BLOCKED on B12).** New `AUDIT_EVENTS` names
  plus exhaustive `notification-rules.ts` updates plus the audit-coverage test's
  expectations, in one change.
- **S7 — Interoperability and acceptance evidence (BLOCKED on S4/S5 existing).**
  Re-run interoperability checks against the pinned versions, exercise the negative
  paths (wrong passphrase, tampered header, oversized work factor, budget overflow),
  and only then, separately, consider any deployment-shaped acceptance — which this
  document explicitly does not perform or promise.

**Ordering rationale (PROPOSAL):** S0 → S1 → S2 is decision-first so that no format is
frozen by accident; S3 precedes S4/S5 because both paths need the same dependency and
budgets; S6 trails the routes because audit names should describe routes that exist;
S7 is last because evidence about a feature that does not exist yet would be
evidence about nothing.

---

*End of draft. DRAFT — UNREVIEWED — NOT IMPLEMENTATION-READY. This file is a new,
unreviewed document; it is not an amendment to any approved contract, and it confers
no compatibility or implementation-readiness claim on anything.*
