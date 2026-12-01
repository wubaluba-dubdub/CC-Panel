# Age-based Portability Contract — Draft

> **DRAFT — UNREVIEWED — NOT IMPLEMENTATION-READY.**
>
> This document is a proposal for how a future portability/backup feature *might* use
> `age` encryption as an **alternative** to, or alongside, the proposed CCPX v1 envelope.
> It is not a specification, not an approved change to `docs/PORTABILITY.md` or
> `docs/PORTABILITY-PROTOCOL-DRAFT.md`, and it grants no compatibility, security,
> performance, durability or deployment claim. Nothing here has been implemented,
> reviewed, or deployed. No code, route, migration, test, dependency or configuration was
> added or changed to produce this document. No independent review of this document has
> taken place.
>
> The `§5.7 DRAFT BLOCKER` in `docs/PORTABILITY.md` stands untouched and remains
> authoritative. This file neither lifts it, reinterprets it, nor implies it has been
> lifted. `age` and CCPX v1 are **different formats**; nothing here makes an age file a
> CCPX v1 file or the reverse.
>
> **Revision note.** This revision corrects factual errors in the first version of this
> draft (wrong format description, wrong line references, a cross-install secret proposal
> that could not work, overstated P22/P23 evidence, and claims about the export listing
> that the code does not support). It is still unreviewed.
>
> **P25 note.** Section G adds a **provisional candidate**: an age scrypt stream around a new
> versioned logical payload. It was selected for further design only. It is still
> unreviewed, the inner container is still OPEN, and it is BLOCKED for implementation.
> It is not an approval and not a final choice.

**Label legend** — every substantive statement below carries one of these labels:

- **EXISTING** — behaviour or text that exists in the repository today, cited by path and
  verified symbol or section. Where it is a *design document* rather than code, the
  citation says so. Where the claim rests on a repository search, it says
  "search-based": a search for a term is not proof about every code path.
- **CCPX-PROPOSAL** — the original, unimplemented CCPX v1 design in `docs/PORTABILITY.md`
  and `docs/PORTABILITY-PROTOCOL-DRAFT.md`, gated by `docs/PORTABILITY.md` §5.7.
- **AGE-ALTERNATIVE** — an unreviewed alternative suggested by this draft. No one has
  approved it.
- **SYNTHETIC EXPERIMENT** — a result reported by the P22 or P23 probe reports under
  `~/m22-prompts/`. Those probes used synthetic data in disposable scratch outside the
  product. They were **not** re-run for this document, and their results describe those
  runs only — not the product, not Railway, not real data.
- **OPEN / BLOCKED** — unknown, undecided, or unable to proceed until a reviewer decides
  or the §5.7 gate is cleared by the project's own process.

**Evidence scope** — repository files under `CC-Panel/` at HEAD
`e80683108606fdc545aa9a438541077233d736fa`, plus the P22 report
(`M2.4-P22-age-go-interoperability.report.txt`) and the P23 report
(`M2.4-P23-synthetic-helper-staging.report.txt`). No network, installation, build,
test suite, deployment, real backup or live service was used for this document.
Section G's repository references were re-checked at HEAD
`b6fc9f3a6836d3838cd4cbf12a0234a198f01cea`, under the same restrictions.

---

## A. Status, scope, and limitations

- **EXISTING (code)** — The only export-related route is `GET /api/exports`
  (`src/server/routes/exports.ts`, registered at lines 75-77 with
  `preHandler: requireFullSession`). It calls `ExportsRepository.page()`
  (`src/server/services/exports.service.ts:383`), which runs a keyset-paginated
  `SELECT … FROM exports … ORDER BY created_at DESC, id DESC LIMIT ?` (line 405) over
  the SQLite `exports` table, returning `id, created_at, bytes, state, fingerprint`,
  with the page size clamped to 1..200 (line 384). Limitation: it is a **metadata-only
  listing**. It does not scan a directory, open a file, create, encrypt, verify, download
  or import anything, and it has no filename helper.
- **EXISTING (code)** — The `exports` table (`src/server/migrations/014_exports.sql`)
  stores no file path; its header comment calls it a "list only" table that "the list
  route reads and nothing else writes", and `state` admits only `'recorded'`. The
  route's own comment says a `recorded` row is not evidence that an artifact exists.
  The only `INSERT INTO exports` found by search is in test fixtures
  (`tests/integration/exports.test.ts`, `tests/e2e/seed-exports.ts`); search-based.
  Limitation: there is **no export creator** and therefore **no export files, plaintext
  or otherwise**, produced by the product today.
- **EXISTING (code)** — Route files present in `src/server/routes/`: `api`, `audit`,
  `auth`, `exports`, `files`, `healthz`, `metrics`, `notifications`, `projects`,
  `security`, `sessions`, `settings`, `uploads`. No `/api/import` route exists
  (search-based). `docs/PORTABILITY.md` §7.3 states the import route "is **not yet
  built**".
- **EXISTING (code)** — `package.json` declares no `age` dependency, and no Go helper
  exists in the repository or image.
- **EXISTING (code)** — `AUDIT_EVENTS` (`src/shared/types.ts:632`) contains no
  `export.*` or `import.*` name. `docs/PORTABILITY.md` §11 *proposes* six such names
  (CCPX-PROPOSAL); none exists.
- **EXISTING (code)** — Secret column encryption (`src/server/crypto.ts`): payload
  versions `v1`/`v2` (`PAYLOAD_VERSIONS`, line 118; documented at lines 93-117) and
  `columnAad(table, rowId, column)` (line 154). `v1` binds `secrets:<rowId>:payload`;
  `v2` binds `secrets:<scope>:<name>`. `SecretsRepository` writes `v2`
  (`src/server/services/secrets.service.ts`, `WRITE_VERSION`) and reads each row under
  the AAD its version names (`#aadFor`). Scopes in use include `telegram`
  (`TELEGRAM_SCOPE`, `src/server/services/telegram-config.ts:17`) and `project:<uuid>`.
  Limitation: the AAD only *binds* a ciphertext to a context; it does not decrypt
  anything and is not a substitute for the key.
- **EXISTING (design doc)** — `PANEL_MASTER_KEY` is permanent and has no rotation
  procedure (`docs/SECURITY.md` §"Key rotation"; `docs/DEPLOY.md` "Before you start",
  item 2). `docs/PORTABILITY.md` §1 concludes that "a portable export cannot contain panel
  ciphertext" and that the export "decrypts on the way out and re-encrypts on the way
  in".
- **EXISTING (design doc)** — Two different import concepts exist on paper and must not
  be confused:
  1. **Portable export/import (R1, R2, M2.4)** — `docs/PORTABILITY.md`, a CCPX v1
     `.ccpx` envelope between two panels (CCPX-PROPOSAL, unimplemented, gated by §5.7).
  2. **Importing an unfinished project (R8, M2.8)** — `docs/IMPORT.md`, "Design only.
     Nothing here is built.", a **ZIP upload** or git clone of a project tree, ZIP-only
     per its §3.2. That ZIP is ordinary project input, not a CCPX envelope and not a
     portability payload.
- **Scope note (AGE-ALTERNATIVE)** — This document covers the *contract questions* an
  age-based alternative raises: format layering, secret handling, lifecycle states,
  resource and deployment budgets, and slice ordering. It covers no implementation.

---

## B. Compatibility and contradiction matrix

**Position of this draft (AGE-ALTERNATIVE, pending review):** `age` is a *candidate*
encryption layer. The P25 candidate for what sits inside it is a new versioned logical
payload (G.1). That candidate is unreviewed, its inner container is **OPEN** (G.2), and
implementation is **BLOCKED**. "Age-compatible"
could at most mean that the outer encryption layer interoperates with the tested age
implementations; it never means "the file is CCPX v1".

| # | Item | Existing / proposed position (source) | Age-side observation (source) | Contradiction? | Status |
|---|------|----------------------------------------|-------------------------------|----------------|--------|
| B1 | Container format | CCPX-PROPOSAL: one `.ccpx` file = cleartext header (`magic "CCPX"`, u16 `headerLen`, header JSON), then AES-256-GCM frames, then a trailer frame carrying the manifest (`docs/PORTABILITY.md` §5, §5.7; `docs/PORTABILITY-PROTOCOL-DRAFT.md` §2.2 step 1, §3.1). §5.5 explicitly prefers this bespoke framing over `tar`/`zip`. CCPX is **not** a ZIP container. | age encrypts an arbitrary byte stream; it defines no inner container or manifest (P22/P23 used opaque synthetic bytes) | Yes — two different encrypted formats | **OPEN / BLOCKED:** inner format choice (C.1). Wrapping CCPX bytes in age does not remove CCPX's own cryptographic framing or its §5.7 blockers |
| B2 | Key mode | CCPX-PROPOSAL: passphrase, Argon2id-wrapped data key (`docs/PORTABILITY.md` §5.1, §5.6). EXISTING: no export encryption exists, because no export creator exists (section A) | SYNTHETIC EXPERIMENT: P22 tested **scrypt passphrase** mode only (Go `NewScryptRecipient`/`NewScryptIdentity`; TS `setPassphrase`/`addPassphrase`). **X25519 recipients: untested** | Yes — KDF differs (Argon2id vs scrypt) | **OPEN:** age mode, credential holder, passphrase rules (§5.6) under scrypt |
| B3 | KDF work factor | CCPX-PROPOSAL: KDF bounds checked before KDF work (`docs/PORTABILITY.md` §7.5; protocol draft §2.4) | SYNTHETIC EXPERIMENT (P22 §8, §9a-9b): encryption at logN 14 (TS and Go) plus a Go logN 16 fixture; Go decryption cap `SetMaxWorkFactor(15)` rejected that fixture with `WORK_FACTOR_LIMIT`, 0 B emitted; control at cap 16 passed. TS 0.3.1 has **no** decryption cap API; a hard-coded `logN > 20` guard was seen in source only, never exercised. All factors TEST ONLY | Yes — asymmetric cap | **OPEN:** decryption ceiling and encryption factor (section E) |
| B4 | Header tamper | N/A | P22's test-data mutator **refused** offsets inside the age header region (P22 §6); this is a probe-tool guard, not an age-library result. **Header tampering is untested in P22** for both TS and Go | Unknown | **OPEN:** needs its own evidence; no flaw and no protection is inferred |
| B5 | Wrong passphrase | N/A | SYNTHETIC EXPERIMENT: P22 both readers `AUTH_FAILURE`, 0 B (P22 §9c); P23 helper 0 B staged (P23 TEST-2) | None observed in those runs | Experiment only; no passphrase UX exists |
| B6 | Plaintext before final tag | CCPX-PROPOSAL: verify everything, then apply (`docs/PORTABILITY.md` §7.4) | SYNTHETIC EXPERIMENT: P22 tamper released a 4,128,768 B authenticated prefix; truncations released 0, 65,536 and (Go) 131,072 B (P22 §9c). P23 staged 262,144 of 307,200 B before a corrupted final tag failed, and 196,608 B for a truncation, then removed staging (P23 TEST-2) | Yes — streaming decrypt emits authenticated prefixes before the whole stream authenticates | **AGE-ALTERNATIVE requirement:** nothing parsed as trusted, published or applied before full-stream authentication (D.2) |
| B7 | Manifest | CCPX-PROPOSAL: manifest in a trailer frame; caps BLOCKED (protocol draft §3.6; §5.7 item 3) | age carries no manifest | Yes | **BLOCKED:** any inner document needs its own manifest/caps decision |
| B8 | Import budgets | CCPX-PROPOSAL (design doc): `PANEL_IMPORT_MAX_BYTES`, default 2 GiB (`docs/PORTABILITY.md` §7.3) and `PANEL_IMPORT_MAX_UNCOMPRESSED_BYTES`, default 4 GiB (§7.2), "configurable defaults" (`PLAN.md` decision 4, lines 309-317). Entry count ≤ 100 000 and ratio limits are stated as fixed figures in §7.2, not as env knobs. EXISTING: neither knob appears in `src/` (search-based), including `src/server/env.ts`. Hard-coded constants exist only in disconnected helpers: `IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP = 100_000` (`src/server/utils/import-entry-metadata.ts:51`), `IMPORT_PLAN_MAX_TOTAL_ENTRIES` (`import-plan-foundation.ts:65`), `IMPORT_PLAN_MAX_PROJECTS_EXPERIMENTAL = 1_000` (:73), `IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL = 1_000` (:83), `PATH_LIMITS` 255/4096/depth 64 (`contain-path.ts:82`). `ImportBudget` takes caller-supplied limits and reads no environment. `BODY_LIMIT_BYTES = 64 * 1024` (`src/server/app.ts:75`) | N/A | Yes — documented knobs not configured | **OPEN:** where each budget lives (env knob vs constant) |
| B9 | Secrets across installs | CCPX-PROPOSAL: decrypt on the way out, re-encrypt on the way in; no panel ciphertext in the file (`docs/PORTABILITY.md` §1) | N/A | **Corrected:** the earlier claim that a destination can re-encrypt source-key ciphertext using scope-derived AAD was wrong — AAD cannot decrypt | **AGE-ALTERNATIVE:** see C.2 for the only viable boundary; unimplemented |
| B10 | Display name / description | CCPX-PROPOSAL: listed as transferring (`docs/PORTABILITY.md` §2) | EXISTING: `012_projects.sql` has no such columns (search-based); `project-metadata-collector.service.ts` comment (lines 13-17) records their omission; that collector is imported only by tests (search-based) | Yes — doc vs schema | **OPEN:** add columns or correct §2; not done here |
| B11 | Git metadata | CCPX-PROPOSAL: §6 `metadata` mode carries remote URL, branch, `HEAD`, dirty-file list; §2 lists the git remote | EXISTING: no `child_process`/`execFile`/`spawn(` in `src/**/*.ts` (search-based); the runtime image deliberately omits git (`Dockerfile` runtime-stage comment; `docs/IMPORT.md` §4.6) | Yes — no source for that data today | **OPEN / BLOCKED** for any format that carries it |
| B12 | Audit | CCPX-PROPOSAL: six events (§11). EXISTING: none in `AUDIT_EVENTS`; `notification-rules.ts:173` is `satisfies Record<AuditEventName, AlertRule \| null>` (exhaustive); `tests/integration/audit-coverage.test.ts` requires every mutating route to map to an audit event or be listed in `UNAUDITED_MUTATING_ROUTES` | N/A | Yes — no events yet | **BLOCKED:** must land in the same slice as the routes (section F) |
| B13 | Session strength | CCPX-PROPOSAL: `GET /api/exports` full session; creating and downloading an export, and `POST /api/import/apply`, step-up (`docs/PORTABILITY.md` §10, §11). EXISTING: the listing uses `requireFullSession`, consistent with §11; `requireStepUp` exists (`src/server/plugins/auth.ts:77`) | N/A | None for the listing | Step-up for create/download/apply stays a requirement of any age alternative |
| B14 | Interoperability | N/A | SYNTHETIC EXPERIMENT: `filippo.io/age` v1.2.1 ↔ `age-encryption@0.3.1`, scrypt mode, logN 14, both directions, 8 MiB synthetic fixture, exact SHA-256 match (P22 §8) | None for that pairing and mode | Experiment only; not product compatibility, not X25519 |

No row above is resolved by this document.

---

## C. Payload and data contract

Everything in this section is **AGE-ALTERNATIVE** unless labelled otherwise. Every item
marked **OPEN** or **BLOCKED** prevents freezing any format.

### C.1 Layering: what goes inside age (P25 candidate selected; UNREVIEWED, BLOCKED)

- **EXISTING (design doc)** — CCPX v1 bytes are themselves an encrypted envelope
  (cleartext header, AES-256-GCM frames, trailer; `docs/PORTABILITY.md` §5). They are
  **not** a logical payload. The logical document CCPX would protect (settings,
  projects, credentials, optional workspace files; §1, §2, §6) is a separate thing.
- **Two candidate layerings.** Neither is approved. P25 selects layering 2 as the
  candidate for further design (G.1):
  1. **Full CCPX v1 envelope inside age.** Keeps one existing design, but it is double
     encryption with two KDFs (scrypt outside, Argon2id inside) and two passphrase or
     key decisions. It removes **none** of CCPX's bespoke framing, nor any of the §5.7
     blockers (serialization, AAD, trailer framing, bounded reader). age would add a
     layer, not replace one.
  2. **A new, versioned logical payload inside age.** age provides the encryption and
     the stream authentication, so the inner document needs no frame crypto of its
     own. But it is a **new format**, not CCPX v1. It would still need its own
     serialization, versioning (cf. `docs/PORTABILITY.md` §9), manifest and caps
     (cf. protocol draft §3.6), and entry-type rules. Choosing a generic container
     (`tar`/`zip`) would bring back the entry-type rejection work that §5.5 cites as the
     reason for bespoke framing.
- **BLOCKED** — A *binding* choice between these is a reviewer decision that interacts with
  `docs/PORTABILITY.md` §5.5 and §5.7. This document makes only a provisional, unreviewed
  candidate selection (layering 2, G.1). It approves nothing, leaves the inner container
  OPEN (G.2), and does not alter §5.7.
- **OPEN** — Transport filename and extension. `docs/PORTABILITY.md` §10 proposes
  `panel-export-<YYYY-MM-DD>-<token>.ccpx` for CCPX (CCPX-PROPOSAL; no code implements
  it). An age file would need a distinct name or extension, so it is not mistaken for
  CCPX v1.
- **AGE-ALTERNATIVE constraint** — A transport filename is **not** authenticated by age
  and must not be trusted on import. The earlier claim that age's header carries an
  embedded filename hint has been **removed**: no primary source for it was checked. Any
  metadata that must be trusted (format version, source install id, creation time) would
  have to live **inside** the authenticated plaintext, and be trusted only after
  full-stream authentication (D.2). An outer cleartext metadata wrapper would be a
  separate, unapproved design.

### C.2 Secrets across installs (AGE-ALTERNATIVE, unimplemented)

- **EXISTING (code)** — A destination panel cannot decrypt source ciphertext. The
  ciphertext is AES-256-GCM under an HKDF subkey of the **source** `PANEL_MASTER_KEY`
  (`src/server/crypto.ts`). AAD (`columnAad`, `v1`/`v2`) only binds context; it decrypts
  nothing. The earlier draft's "re-encrypt source ciphertext using the scope-derived AAD"
  was **wrong** and has been removed.
- **AGE-ALTERNATIVE — the only viable boundary**, consistent with
  `docs/PORTABILITY.md` §1. It is not implemented:
  1. On export, the **source** panel decrypts the authorized secrets with its own key
     (via `SecretsRepository`, which returns `SecretString`).
  2. The logical secret values travel only inside the age-encrypted transfer.
  3. On import, only after full-stream age authentication and complete validation
     (D.2), the **destination** panel encrypts each value under its **own**
     `PANEL_MASTER_KEY`, with the correct `v2` scope/name AAD for that destination
     row. Example: `project:<uuid>` for the destination project's UUID, and a new UUID
     for "import as a copy" (`docs/PORTABILITY.md` §4.3).
  4. The source master key is **never** transported.
- **OPEN** — Plaintext exists transiently on both sides: in process memory, and possibly
  in private staging (D.2). It must never enter logs, audit metadata, response bodies or
  unprotected files. Whether plaintext may touch a persistent volume at all — and if so,
  its file mode, cleanup, and cleanup after a crash — is **OPEN**. No memory zeroization
  is claimed; P23 itself states that JavaScript and Go cannot guarantee it.
- **EXISTING (code)** — Legacy `v1` secret rows are rewritten to `v2` at boot by
  `SecretsRepository.upgradeLegacyPayloads()` (`secrets.service.ts:227`, called from
  `src/server/app.ts:758`). This needs the source key and runs locally; it is not a
  cross-install mechanism. `users.totp_secret_encrypted` also uses the `v1` default
  (`crypto.ts` comment, lines 113-116), but TOTP is excluded from transfer anyway.
  Under this boundary the version of a source row only matters to the source's own
  decrypt step. Whether every source secret row decrypts at export time is **OPEN**
  (unverified for real installs).
- **EXISTING (design doc) — exclusions preserved** (`docs/PORTABILITY.md` §2): the admin
  account and password hash, TOTP secret and recovery codes, sessions, base path, audit
  log (replaced by one `import.applied` row), `PANEL_MASTER_KEY`, per-project hook token
  and panel-wide hook shared secret (regenerated by import). Conversation history is
  off by default, behind an explicit checkbox. This draft adds no behaviour for any
  other field.
- **OPEN** — Display name/description (B10) and git metadata (B11) are not claimed as
  transferable until those rows are resolved.
- **OPEN** — Identity policy. The CCPX-PROPOSAL (§4.3) is: UUID absent → create; UUID
  present → skip by default; slug taken → deterministic rename. EXISTING (code, test-only
  use): the disconnected planner `src/server/utils/import-plan-foundation.ts` assigns
  `skip_existing` to a source UUID already in the target list, and
  `candidate_requires_resolution` otherwise. It does no slug or name/URL deduplication
  and authorizes nothing (its own header comment).
- **OPEN** — Timestamp fidelity, and the single `import.applied` audit row versus history
  (§2, "The audit log specifically").

### C.3 Entry and path contract (reuse existing helpers)

- **EXISTING (code)** — Helpers that exist today:
  - `src/server/utils/contain-path.ts`: `validateRelativePath`, a pure lexical check
    using `PATH_LIMITS` (255-byte component, 4096-byte path, depth 64). Its
    `resolveInProject` does the `lstat`/`realpath` symlink refusal and is called by
    `src/server/services/files.service.ts` (search-based).
  - `import-entry-path.ts`: lexical validation of one prospective import entry. It is
    explicitly "Disconnected", reuses `validateRelativePath`, and deliberately does
    **not** call `resolveInProject`: no symlink handling, no containment, no filesystem.
  - `import-budget.ts`: an in-memory counter with caller-supplied limits.
  - `import-entry-metadata.ts` and `import-plan-foundation.ts`: both "Disconnected".

  Limitation: the import helpers are imported only by unit/integration tests
  (search-based). No product import path runs them, and none has seen age-decrypted
  data. There is no denylist in `import-entry-path.ts`.
- **AGE-ALTERNATIVE** — Any future import must reuse these helpers, plus a real
  containment check at write time, rather than a parallel set.
- **BLOCKED** — No import route exists (section A), and the budget placement (B8) is
  undecided.

### C.4 What the contract must not claim (constraint)

- **EXISTING (design doc)** — `docs/PORTABILITY.md` §5.7 is marked "DRAFT BLOCKER — not an
  implementation-ready interoperable contract". It must be re-marked only after its listed
  prerequisites are specified and reviewed. This draft does not soften that and is not
  such a review.
- **AGE-ALTERNATIVE** — Any future compatibility sentence must name the exact versions,
  mode (scrypt vs X25519), work factors, byte counts and direction tested. It must
  still be reviewed before it enters a specification. P22 supports only: scrypt, logN 14,
  the two named versions, both directions, one 8 MiB synthetic fixture.

---

## D. Lifecycle state machine

All states below are **AGE-ALTERNATIVE**. No part of the import lifecycle exists in the
product today. P23 is cited only for what one synthetic probe showed.

### D.1 Export side (AGE-ALTERNATIVE)

```
requested -> building (private staging) -> encrypted -> verified -> recorded -> listed
                                                                   -> (retention: swept | kept)
```

- **EXISTING (code)** — Only `listed` has code: `GET /api/exports` reads metadata rows from
  the SQLite `exports` table (section A). No state before it exists, and nothing writes the
  table outside tests (search-based).
- **EXISTING (code)** — `$DATA_DIR/exports` and `$DATA_DIR/exports/incoming` are created
  at start (`entrypoint.sh` `LAYOUT_DIRS`, lines 73-74; `src/server/app.ts`
  `ensureDir` calls, lines 325-326, whose comment says "The export feature is not
  built"). Limitation: a directory existing is not a retention policy. No sweep of
  either directory exists in `src/` (search-based). The retention sweep in
  `docs/PORTABILITY.md` §10 and the boot sweep of `incoming/` in `PLAN.md` decision 4
  are design only.
- **CCPX-PROPOSAL** — Write to the volume, verify by reading back, then offer the
  download (`docs/PORTABILITY.md` §10). Any age alternative should keep verify-after-write.
- **OPEN / BLOCKED** — Retention and behaviour when the volume fills.

### D.2 Import side (AGE-ALTERNATIVE)

Four activities are kept distinct: **reading** ciphertext, **private staging** of
decrypted bytes, **trusted parsing**, and **applying** to the destination.

```
received (ciphertext in incoming/, counted against byte budget)
  -> decrypting (ciphertext read; authenticated plaintext prefixes MAY be written to
  |              private staging; nothing parsed as trusted, nothing published)
  |    \-> rejected-before-apply: auth/KDF-cap/integrity/truncation/budget/timeout
  |          (ciphertext may have been read and prefixes staged; staging removed on
  |           normal failure; nothing published or applied)
  -> authenticated (whole age stream authenticated to EOF)
  -> parsed + validated (paths, budgets, manifest, versions) -> planned (dry run)
  |    \-> rejected-before-apply: path/budget/plan/version failure (nothing applied)
  -> applying  -> applied (skip / create only)
       \-> failed-during-apply (destination state NOT guaranteed unchanged; see D.3)
```

- **SYNTHETIC EXPERIMENT** — In P23's one-file staging/publish workflow (P23 TEST-2), a
  corrupted final tag left 262,144 of 307,200 plaintext bytes in private staging
  before the failure. A truncation left 196,608 B. A wrong passphrase, a modified first
  chunk, and the logN-16 cap rejection (P23 TEST-3) left 0 B. In every case staging was removed after
  the child was reaped, and nothing was published. Publish used create-if-absent
  (link then unlink). A publish onto a pre-existing final file failed with
  `final-exists` and left it byte-identical (P23 TEST-1). Limitation: one synthetic file
  in disposable scratch. It is **not** per-entry import publication, not an
  implemented feature, not multi-file or cross-project, not database-coupled. P23 states
  that it is no proof against hostile paths, symlinks, races, crash or power loss.
- **AGE-ALTERNATIVE requirement** — Successful full-stream age authentication must
  precede any trusted parsing, planning, publication or application. Decrypted bytes
  **can** be written to private staging before then (P23 shows this). So the contract
  must not claim "no bytes written" on a failed decrypt. It must claim only "nothing
  published or applied".
- **OPEN** — Staging design: where plaintext staging lives (process memory vs
  `/data/exports/incoming` on the persistent volume), file modes, byte caps, cleanup on
  normal failure, cleanup after restart, and confidentiality of plaintext left on a
  persistent Railway volume after a crash.
- **CCPX-PROPOSAL (tentative initial-release requirements)** — Skip-by-default for
  existing UUIDs; overwrite and import-as-copy only by explicit per-project opt-in
  (`docs/PORTABILITY-PROTOCOL-DRAFT.md` §5.1). Overwrite is **BLOCKED** pending a durable
  journal, crash-phase recovery, same-filesystem checks, the SQLite commit boundary,
  concurrency control and fsync semantics (§5.2). This draft proposes the age alternative
  ship, if ever, with overwrite **disabled**.
- **BLOCKED** — Cross-file and file-plus-database durability. The CCPX-PROPOSAL in
  `docs/PORTABILITY.md` §8 (staging, renames, then one SQLite transaction last, no
  journal) is itself qualified by protocol draft §5.2/§5.3, which record P7 evidence of
  DB/filesystem divergence after a simulated crash.

### D.3 Failure and re-entry (AGE-ALTERNATIVE)

- **Rejection before apply** (decrypt, authentication, validation or plan failure): the
  contract aims for "destination projects, files and database rows unchanged". Normal-
  failure cleanup removes staging. Limitation: this holds only for a failure the process
  survives. It does not cover a process crash, container restart or power loss, after
  which staging may remain. Restart cleanup is OPEN (D.2).
- **Failure during apply**: the contract **cannot** promise "destination exactly
  unchanged" without a durable atomic or journal design, which does not exist. It can
  promise only what a reviewed design proves. **BLOCKED** with §5.2.
- **OPEN** — Resume vs retry-from-zero after a partial apply. Both depend on the
  blocked durability design. No code today can identify what a partial apply wrote.

---

## E. Resource and Railway budgets

Every number here is either an observed value from a synthetic experiment or a gap.
Nothing is an accepted budget.

- **SYNTHETIC EXPERIMENT (P22 §8, §9a; TEST ONLY)** — Encryption work factor: TS
  `ts-enc-14` and Go `go-enc-14` both encrypted at logN 14. A Go logN 16 fixture was
  created for the cap test. Decryption cap: Go `SetMaxWorkFactor(15)` accepted logN 14
  files and rejected the logN 16 fixture, with `WORK_FACTOR_LIMIT`, 0 B emitted,
  recorded op time 0 ms and ~2.8 MB peak RSS. The non-vacuous control
  `SetMaxWorkFactor(16)` decrypted the same file. Go did **not** encrypt at logN 15; 15
  was only a decryption cap. Limitation: "0 ms" is a rounded timer reading for one
  run. It does not prove the absence of all work or any general resource bound.
- **SYNTHETIC EXPERIMENT (P22 §9b)** — TS `age-encryption@0.3.1` exposes no decryption
  cap; the TS reader decrypted the logN 16 fixture. The `logN > 20` guard was seen in
  source and never exercised.
- **SYNTHETIC EXPERIMENT (P22 §11; P23 §8, §15)** — A per-file work-factor cap is not a
  resource boundary. It does not cap total memory, concurrent KDFs or CPU.
- **OPEN / BLOCKED** — One explicit decryption ceiling and encryption factor. With the
  TS library this cannot be enforced by configuration (no cap API), which bears on
  any TS-only design.
- **SYNTHETIC EXPERIMENT (P23 TEST-6, §9)** — One synthetic Node supervisor admitted at
  most one active helper operation, with a queue of capacity 1 and a third request
  rejected. P23 states this is a single-operation policy, not a global scheduler or
  memory bound. Limitation: no queue, helper, timeout or IPC machinery exists in the
  product.
- **OPEN** — Aggregate import budgets (bytes, uncompressed bytes, entries, path bytes,
  wall-clock time) and their placement (B8). `BODY_LIMIT_BYTES` (`app.ts:75`) covers
  ordinary JSON bodies. `docs/PORTABILITY.md` §7.3 proposes a scoped route-level
  exception for the import upload, not yet built.
- **EXISTING (design doc / config)** — Deployment shape: one SQLite file on one volume,
  exactly one replica (`docs/DEPLOY.md` "Before you start", item 1; "One service, one
  volume, one replica." in §4; `.railway/railway.ts` `replicas: { "ams": 1 }`). Restarts
  happen: with App Sleeping on, "every sleep is a restart" (`docs/DEPLOY.md` §9).
  Limitation: these are documented assumptions. No portability behaviour has been
  tested on Railway (`docs/PORTABILITY-PROTOCOL-DRAFT.md` §1, Phase 6 "Not started").
  Railway fsync and volume guarantees are unverified (§5.2/§5.3). This draft ran no
  deployment.
- **OPEN** — Free space. EXISTING (code): a disk reading exists (`readDisk`, which uses
  `statfsSync`, in `src/server/services/resources.service.ts:273-278`). It is used by
  `ProjectStoreService.checkDisk()` as a percentage-threshold guard on project creation
  (`project-store.service.ts`). There is **no** import- or export-specific free-space
  check. `docs/PORTABILITY.md` §7.2 (512 MiB floor) and `PLAN.md` decision 4 (re-check
  during the write) are design only.
- **OPEN** — Streaming vs buffering of the inner document depends on the C.1 layering
  (P25 candidate: layering 2) and on the still-OPEN inner container (G.2).
  A manifest-in-trailer design (CCPX §5.4) cannot validate entries against the manifest
  until the end. Under either layering, trusted parsing waits for full-stream
  authentication (D.2), so plaintext must be staged or held somewhere — a memory/disk
  budget question that remains OPEN.

---

## F. Implementation slices (dependency-ordered)

No slice has started, and this document starts none. **Rule applied throughout:** a slice
that exposes a sensitive action publicly must carry its authorization (full session /
step-up), its audit events, its notification rules, its `audit-coverage` mapping and its
`EXPECTED_ROUTE_TREE` update **in the same slice**. Audit and authorization never trail
the route.

- **S0 — Reviewer decisions (BLOCKED on review).** Resolve as decisions: C.1 layering
  (P25 candidate in G.1, to be confirmed or rejected) and inner container (G.2), B2 mode,
  B3/E work factors, B4 header-tamper evidence, B8 budget placement, B10/B11, C.2 staging
  and identity policy, D.1 retention, D.2 staging design, D.3 durability, E free-space and
  aggregate budgets.
- **S1 — Gate handling (BLOCKED on S0 and reviewer action).** Only the project's own review
  process may revisit `docs/PORTABILITY.md` §5.7 or decide that an age alternative
  replaces or sits beside it.
- **S2 — Format specification (BLOCKED on S0/S1).** A reviewed spec for the chosen inner
  format, its versioning, manifest and caps, plus test vectors. Documentation only.
- **S3 — Disconnected library work (BLOCKED on S2).** Dependency choice pinned by review.
  Codec, staging and budget helpers with unit tests. **No route**, no public action.
- **S4 — Export, end to end (BLOCKED on S3 and D.1).** In **one** slice: the
  `POST /api/exports` / download routes with step-up (§10/§11), the `export.*` events in
  `AUDIT_EVENTS`, `notification-rules.ts` entries, `audit-coverage.test.ts` mappings,
  `EXPECTED_ROUTE_TREE` updates, verify-after-write and retention.
- **S5 — Import dry run and apply, skip/create only (BLOCKED on S3, D.2 staging design,
  and D.3).** In **one** slice: routes with their session/step-up gates, the `import.*`
  events, notification rules, the audit-coverage mapping and `EXPECTED_ROUTE_TREE`.
  Full-stream authentication before trusted parsing. The C.2 secret boundary
  (destination re-encrypts plaintext values under its own key; no ciphertext
  re-wrapping). Overwrite disabled.
- **S6 — Overwrite (BLOCKED on protocol draft §5.2).** Only after a durable recovery
  protocol is designed, reviewed and tested.
- **S7 — Acceptance evidence (BLOCKED on S4/S5).** Interop re-checks against pinned
  versions; header-tamper, X25519 (if chosen), budget and crash/restart tests; and only
  then, separately, any Railway staging acceptance. This document performs and promises
  none of it.

**Ordering rationale (AGE-ALTERNATIVE):** decisions before formats; disconnected code
before routes; and every publicly reachable sensitive action ships together with its
authorization and audit, so that no deployed build ever has an unaudited export or import.

---

## G. P25 provisional candidate and delivery map

> **P25-CANDIDATE — selected for further design, still UNREVIEWED, and BLOCKED for
> implementation.** This is not CCPX v1, not a specification, not a security audit, and not
> a decision about `docs/PORTABILITY.md` §5.7. That gate is unchanged and its conditions stay
> authoritative. No envelope, export, import, route, dependency or real-data trial is
> authorized. Repository facts in this section were checked at HEAD
> `b6fc9f3a6836d3838cd4cbf12a0234a198f01cea`. Labels are as in the legend, plus
> **P25-CANDIDATE**, which marks the candidate direction this section proposes. It is a
> subset of AGE-ALTERNATIVE and has the same unreviewed status.

### G.1 Decision and tradeoffs

**P25-CANDIDATE:** one `age` **scrypt-passphrase** stream around a **new, versioned logical
payload** (C.1 layering 2). The full CCPX envelope is **not** nested inside age by default.

| | Candidate: age around a new logical payload | Not the default: age around full CCPX v1 |
|---|---|---|
| Crypto layers / KDFs | one (age scrypt) | two (age scrypt + CCPX Argon2id), two passphrase decisions |
| Bespoke crypto to specify | none in the payload; the age format is used as-is | all of §5.7: serialization, AAD, trailer framing, bounded reader |
| §5.7 blockers | not inherited as *envelope* items. Their non-crypto parts (manifest bounds, serialization, test vectors) reappear for the payload (G.2) | inherited unchanged |
| Cost | a **new format**: needs its own spec, versioning, manifest, caps and entry-type rules | keeps one existing (unimplemented) design |

- **SYNTHETIC EXPERIMENT basis, limited:** P22 (scrypt, logN 14, `filippo.io/age` v1.2.1 ↔
  `age-encryption@0.3.1`, one 8 MiB fixture). The P22/P23 Go `SetMaxWorkFactor` cap and
  P23 staging behaviour. **X25519 is not tested and not required.** All work factors are
  TEST ONLY. Production scrypt parameters, a Go helper vs the TS library (the TS library has
  no decryption-cap API, E), licensing and security-update posture, and Railway sizing are
  **OPEN** pending current verification and review.
- **Constraints:** the transport filename and extension are an **untrusted hint** only. age
  metadata is **not** presumed to carry a filename (C.1). The extension must differ from
  `.ccpx`, and its exact value is OPEN. **Current CCPX readers are not expected to read this
  format.** None exists in code. A CCPX v1 reader as designed requires the `CCPX` magic
  (§5.7), and nothing here makes an age file start with it. Format identity and version
  live **inside** the authenticated plaintext.
- **Process (not performed here):** this candidate can become a contract only through an
  explicit, reviewed change. That means a written format spec with test vectors (F S2), an
  independent security review, and the project's own decision on how it relates to
  `docs/PORTABILITY.md` §5.5/§5.7 and §9. Until then the gate documents are unchanged.

### G.2 Inner payload candidate (container OPEN)

**Assessment.** The evidence supports specifying **requirements**. It does not support
choosing a container, so the **container is OPEN**.

| Option | For (repo evidence) | Against (repo evidence) |
|---|---|---|
| Uncompressed TAR-style archive + versioned JSON manifest + opaque names | §5.5's "What would change my mind" names "`tar` inside the envelope, with the entry-type rejection list from §7 restored in full" as the conditional fallback. §5.4's end-to-end entry layout is "the same trick `tar` uses". Uncompressed means no §7.2 ratio checks inside the container | §5.5's whole objection: a tar reader must *reject* six entry types on every path. `IMPORT.md` §3.2 chose ZIP-only for R8 to avoid exactly that. `IMPORT.md` §3.3: "Node ships neither a ZIP nor a tar reader", so a dependency is needed. `package.json` has none (search-based) |
| ZIP + manifest | `IMPORT.md` §3.2/§3.3 already plans a ZIP reader (`yauzl` named as a candidate, not pinned) for R8. Reuse could mean one reader | `IMPORT.md` §3.2 lists ZIP-specific rejections (local header vs central directory, encrypted entries, spanned archives, ZIP64 size checks, non-UTF-8 names). Compression brings back §7.2 ratio checks |
| No generic archive: manifest + length-delimited objects (cf. §5.4 layout without frame crypto) | cannot express links/devices (the §5.5 argument), no dependency | a format the project must specify itself. **Not designed here** — this draft adds no custom binary format |

**Opaque names (P25-CANDIDATE property for any archive option).** Archive entry names would
be writer-chosen, fixed-pattern ASCII object ids (exact pattern OPEN). The reader rejects
any name that does not match the pattern. User paths therefore never appear as container
entry names, and the container's own name encoding never has to carry Unicode, long or
hostile user paths. The manifest's **logical paths are still untrusted input**. Each one
goes through `validateImportEntryPath` (`src/server/utils/import-entry-path.ts:140`, which
reuses `validateRelativePath`, `contain-path.ts:138`). At write time, `resolveInProject`
(`contain-path.ts:181`) is required as well (§7.1, `IMPORT.md` §3.1). Opaque names move the
path problem into the manifest. They do not remove it.

**Container-independent requirements (all PROPOSED; none implemented):**

| # | Proposed requirement | Existing code to reuse, or gap |
|---|---|---|
| R1 | Format id + version inside the plaintext; unknown/future version rejected before any other parsing (cf. §9) | none for this format |
| R2 | Manifest strictly size-bounded before parsing. Duplicate JSON keys rejected. Unknown fields policy fixed by spec. Serialization rule fixed if any hash/fingerprint covers manifest bytes (cf. §5.7 item 1) | gap; whether the parse path detects duplicate keys is **to verify** |
| R3 | Closed set of object types (e.g. regular-file bytes, settings document, secret value set). No other type accepted | gap |
| R4 | Canonical root-relative logical paths per §7.1 | `validateImportEntryPath` (exists, disconnected) |
| R5 | Exactly one object per manifest entry and vice versa. Duplicate object ids, duplicate logical paths, case-fold/ancestor-vs-file collisions, and missing or extra objects all rejected | partial: `checkImportEntryMetadata` rejects **exact** duplicate validated paths (`duplicate_path`), but its header says it does **not** check case-fold or ancestor-vs-file collisions. `buildImportPlanFoundation` rejects duplicate source/target UUIDs. Object↔manifest matching is a gap |
| R6 | Per-entry and aggregate bounds on bytes, entry count, path bytes and manifest bytes. Declared sizes checked against actual bytes, and overrun is a hard abort (§7.2) | `ImportBudget` (`import-budget.ts:140`), `checkImportEntryMetadata` (`import-entry-metadata.ts:213`, cap 100 000), `PATH_LIMITS` (`contain-path.ts:82`). Values and placement OPEN (B8) |
| R7 | Per-object integrity (length + digest in manifest) and container-level truncation detection, **in addition to** age stream authentication | gap |
| R8 | Symlinks, hardlinks, devices, fifos, directories-as-entries, and any unsupported metadata (modes, owners, times, extended attributes) rejected. Every file written as a regular file with a fixed mode (cf. `IMPORT.md` §3.2) | gap; reader-specific |

**Decisive evaluation plan (to close the container choice; documentation work first):**

1. Write the reader requirement matrix: R1–R8 × each option, counting the rejections each
   option needs.
2. Apply the `IMPORT.md` §3.3 library criteria (entry-at-a-time streaming, metadata before
   bytes, no filesystem writes of its own, clean `npm audit --omit=dev`, small enough to
   read) to the TAR and ZIP candidates. This is done by the milestone that builds it, per
   §3.3, and the result is recorded in `CLAUDE.md`'s pinned-versions table.
3. Prefer the option whose rejections are fewest and structurally enforced. Prefer sharing
   a reader with R8 if one option serves both.
4. Record the choice in the S2 spec, with synthetic test vectors (G.5), and submit it for
   review.

No archive implementation, probe or dependency is part of this step.

### G.3 Data and keys

| Class | Carried | Source (EXISTING) / status |
|---|---|---|
| Project metadata | UUID, slug, created_at | `collectPortableProjectMetadata` → `PortableProjectMetadata { uuid, slug, createdAt }` (`project-metadata-collector.service.ts:104`, test-only use) |
| Project display name / description | OPEN | not in `012_projects.sql` (B10) |
| Global settings, `settings.json` documents, provider credentials, Telegram config | per `docs/PORTABILITY.md` §2 (CCPX-PROPOSAL) | exact tables/columns/files **to verify**. Secret scopes `telegram` and `project:<uuid>` exist (A, C.2) |
| Git metadata | OPEN / BLOCKED | B11 (no git in the image) |
| Workspace files | optional (§6 modes) | `ProjectStoreService.workspaceDir` (`project-store.service.ts:329`) |
| Conversation history (`claude-home`) | **opt-in, off by default** (§2) | `ProjectStoreService.claudeHomeDir` (`project-store.service.ts:475`) |
| Excluded | account, TOTP/recovery codes, sessions, base path, audit log, `PANEL_MASTER_KEY`, hook token/secret | §2, unchanged |

- **Secret boundary (unchanged from C.2):** the source decrypts its own secrets. The values
  travel only inside the age stream. After complete authentication **and** validation, the
  destination encrypts them under its **own** master key with the correct `v2` scope/name.
  Source-key ciphertext is never copied, and the source master key is never exported.
- **OPEN design items:** transient plaintext in memory and in staging on both sides,
  including staging confidentiality, quotas, retention, crash cleanup, and whether plaintext
  may touch the persistent volume at all. Memory zeroization is **not** guaranteed (P23).
  Nothing here promises "no plaintext on disk" without a design that achieves it.
- **OPEN — source snapshot consistency.** No existing helper provides a consistent
  files + SQLite snapshot. `npm run backup` (`src/server/cli/backup.ts`) snapshots
  `panel.db` only, through SQLite's online backup API. It is not a logical export and does
  not cover workspaces. Whether the collector's query and secret reads would share one read
  transaction is **to verify**. Cases the design must handle:
  - a workspace file edited, uploaded, deleted or renamed during the walk (file browser,
    uploads, a running Claude Code session);
  - TOCTOU between the §6 size estimate and the read, and between hashing and streaming;
  - a project created or deleted while the export runs;
  - a secret changed between metadata and value reads;
  - a restart mid-export ("every sleep is a restart", `docs/DEPLOY.md` §9).

  Whether to quiesce, detect and fail, or accept per-file consistency only is OPEN.

### G.4 Lifecycle and safety

```
EXPORT  requested[step-up, audit] -> snapshotting(G.3 OPEN) -> building+encrypting(age)
        -> written(private, not listed) -> verified(full re-decrypt + manifest check)
        -> recorded(exports row) -> listed[full] / downloaded[step-up, audit] -> swept
        any failure -> failed (cleanup; crash leaves orphans: restart sweep OPEN)

IMPORT  received(ciphertext, byte budget) -> decrypting(prefixes MAY reach private staging;
        untrusted) -> authenticated(age EOF) -> validated(R1-R8, budgets, hashes)
        -> planned(dry run[full, audit], fingerprint) -> apply[step-up, fingerprint match]
        -> applying -> applied(skip-existing/create only)
        before apply: any failure -> rejected-before-apply (nothing applied; staging removed
                      on normal failure; crash cleanup OPEN)
        during apply: failure      -> failed-during-apply (destination NOT guaranteed
                      unchanged; no atomicity/crash-recovery claim, D.3)
```

- Full age authentication and full payload validation precede **trusted parsing** and any
  destination mutation. Authenticated prefixes may already have been released and staged
  before later corruption is detected (B6, P22/P23). This depends on a practical staging
  and resource design (OPEN). One OPEN alternative to plaintext staging is two decrypt
  passes: authenticate first, then parse, with a ciphertext digest check between them. It
  costs a second KDF and decrypt, and the second pass's parse is still provisional until
  that pass reaches EOF.
- The dry-run → apply binding needs a fingerprint. §2/§7.6 define it over CCPX header bytes,
  which this format lacks. The new definition (e.g. over the received ciphertext) is
  **OPEN**.
- Skip-existing by default. **Overwrite disabled** until a durable recovery protocol is
  designed and reviewed (protocol draft §5.2). Import-as-copy is OPEN (C.2).
- Every exposed sensitive operation ships with its session/step-up gate and audit event in
  the same slice (F rule). The age-format failure categories for `import.rejected` (§11 lists
  CCPX-oriented ones such as `kdf_out_of_range`) are OPEN.

### G.5 Implementable slices mapped to the repository

All slices are **BLOCKED** by the review process (F S0–S2). Envelope/age code and any
real-data trial stay **BLOCKED** until the applicable gate is explicitly resolved. "To
verify" means the name was not confirmed in this repository.

| Slice | Real files / symbols (EXISTING unless marked) | Depends on |
|---|---|---|
| S2 spec | this doc, `docs/PORTABILITY.md` (only by reviewed change) | review |
| S3a manifest/path validator (disconnected, synthetic data, no age) | `validateImportEntryPath` (`import-entry-path.ts:140`), `checkImportEntryMetadata` (`import-entry-metadata.ts:213`), `ImportBudget` (`import-budget.ts:140`), `PATH_LIMITS` (`contain-path.ts:82`); new collision checks (file name to verify) | S2 |
| S3b planning | `buildImportPlanFoundation` (`import-plan-foundation.ts:240`), statuses `skip_existing` / `candidate_requires_resolution` | S3a |
| S3c metadata/secret collection (disconnected) | `collectPortableProjectMetadata` (`project-metadata-collector.service.ts:104`); `SecretsRepository.get/list/set` (`secrets.service.ts:162/176/126`) | S2, G.3 snapshot decision |
| S3d age codec + staging | **BLOCKED** (gate); Go helper vs TS library OPEN; no dependency today | gate, E |
| S4 export | `exportRoutes` (`src/server/routes/exports.ts`, registered `routes/api.ts:132`); `ExportsRepository` (`exports.service.ts:355`); `014_exports.sql` allows only `state 'recorded'` (a new migration is needed; number to verify); `requireStepUp` (`plugins/auth.ts:77`); `AUDIT_EVENTS` (`src/shared/types.ts:632`); `notification-rules.ts:173`; `ROUTE_TO_AUDIT_EVENT` / `UNAUDITED_MUTATING_ROUTES` (`tests/integration/audit-coverage.test.ts`); `EXPECTED_ROUTE_TREE` (`tests/integration/secret-leak.test.ts:78`); `readDisk` (`resources.service.ts:273`); `exports/` dirs (`app.ts:325-326`) | S3a–S3d |
| S5 import dry run/apply | new route file (name to verify) in its own `register()` child context with scoped `bodyLimit` (§7.3 pattern, as `routes/files.ts` / `routes/uploads.ts`); `resolveInProject`; `ProjectStoreService.projectDir/workspaceDir` (`project-store.service.ts:324/329`); same audit/route-tree files as S4 | S3a–S3d, D.2 staging design, D.3 |

**Acceptance tests (proposed, synthetic only; none exists):**

- **Keys:** two installs with different `PANEL_MASTER_KEY`. Synthetic credentials decrypt on
  the destination under its own key. No source ciphertext appears in the destination DB
  (cf. §12 "Round trip").
- **Tamper/truncation:** wrong passphrase; flipped byte in body; truncation at several
  offsets; work factor above the cap. Assert nothing is applied, staging is removed on
  normal failure, and the category is correct. Header tamper needs its own evidence (B4).
- **Malicious entries:** every §7.1 row; names off the opaque pattern; link/device/fifo
  entries; manifest/object mismatch (missing, extra, duplicate); declared-vs-actual size
  lies.
- **Unicode/collisions:** NFC/NFD pairs, case-fold pairs, ancestor-vs-file, slug collision
  after NFC (§12).
- **Resource exhaustion:** oversized manifest, entry count above cap, aggregate bytes above
  budget, free-space refusal via stubbed `readDisk`, concurrent KDF requests.
- **Concurrency:** two exports/imports at once; export while workspace files change (G.3);
  import while the target project is edited.
- **Secret leaks:** the `secret-leak.test.ts` sweep style over logs, audit metadata,
  responses, staging remnants, and the encrypted file plus the decrypted payload (§12
  "Absence").
- **Skip-existing:** re-import of the same file changes nothing (§12 "Not sync").
- **Crash/restart:** kill during decrypt-to-staging, between validation and apply, and
  during apply. Assert restart cleanup and report what partial state remains; claim no
  atomicity.

Already-passed earlier tests are not re-run as part of this map. Neither a new isolated
crypto probe nor unrelated upload tests are a prerequisite of the next step.

### G.6 Railway path

- **Local synthetic tests** (G.5) come first. They use disposable data only.
- **Future Railway staging — documented project assumptions to verify, not verified platform
  facts:** one service, one replica (`.railway/railway.ts` `replicas: { "ams": 1 }`;
  `docs/DEPLOY.md` §4), and one persistent volume mounted at `/data` (`volumeMounts`;
  `PANEL_DATA_DIR` default `/data`, `src/server/env.ts:179`). The config declares
  `sizeMB: 500` for that volume. Whether that is the live size is unverified. Ciphertext
  in `incoming/`, any plaintext staging and the finished export all compete for it. §7.2's
  proposed 512 MiB free-space floor (CCPX-PROPOSAL) is larger than a 500 MB volume, so, as
  written, it would refuse every import there. Headroom is an **OPEN** sizing decision.
- Plaintext staging on `/data` would be **persistent** plaintext across restarts and crashes
  unless the staging design (G.3) prevents it.
- **No deployment acceptance has occurred**, and this task changed no platform
  configuration.

## H. P35 — inner-container decision and draft contract

> **P35-BLOCKED — DECISION BLOCKED.** One evidence-based decision attempt and its minimum
> contract; not a selection or approval. §5.7 and all existing
> blockers are untouched; nothing is pinned. Evidence read at HEAD
> `e826beb26e25d778a80d0d13251c6aca57e3f62f`; fixtures synthetic.

### H.1 Facts

- **Evidence base (hashes re-verified).** P31's probe (`a242b5d7…f77`) left the container
  OPEN: ZIP+manifest needs 19 self-implemented rejections, manifest+objects 13, TAR-style 19 —
  counts, not safety rankings. P32 executed yauzl 3.4.0 in isolation
  (130 PASS/0 FAIL/20 GAP; audit 0 vulnerabilities at one instant; source read): no CRC-32
  verification, no automatic local/central agreement, malformed payloads returned, per-entry
  disk-start not exposed, no non-seekable API (a seekable stage is required). ZIP64-over-cap,
  top-directory normalisation and §7.2 limits were never exercised.
- **Existing-document conflict, delimited here.** `IMPORT.md` §3.2 says "never read a ZIP
  entry's external attributes" yet also requires reporting which entries claimed executability,
  while R8 requires rejecting special types and unsupported metadata. Ignoring attributes or
  always writing a regular file does not demonstrate rejection. ZIP carries special-type
  claims: mode bits, the directory suffix, and possibly type-carrying extra fields (not
  probed). Resolving it needs a §3.2 decision this task does not make.
- **CCPX vs age.** §G.1's age stream wraps a new logical payload and does not nest CCPX v1;
  CCPX v1 remains §5.7 and `PORTABILITY-PROTOCOL-DRAFT.md`, gated. Their relationship is an
  unfinished project decision (§G.1) — **unclear, recorded as such**.
- **P33/P34 (local commits).** `checkImportEntryAncestorConflicts`
  (`d61ce19ea008a99750d74e3c74aea4cf38b4145a`) rejects `a`+`a/b` in either order by exact,
  case-sensitive, component-boundary matching; `buildFileOnlyImportPlanFoundation`
  (`e826beb26e25d778a80d0d13251c6aca57e3f62f`) is a separate opt-in planner composing it. The
  old planner and all runtime workflows are unchanged; neither planner is a real import. The
  two treat caller records differently: the standalone P33 helper validates its input itself —
  phase 1 runs the existing metadata check over the caller's array, phase 2 re-validates each
  path immediately before indexing — and then **rereads those caller-owned records** across its
  two passes; it snapshots nothing. The
  opt-in P34 file-only planner is what snapshots: `snapshotFileOnlyEntries` copies each
  entry's `path` and `declaredBytes` into plain objects (at most `maxEntries + 1` records)
  before invoking the helper, so both passes compare pinned values; only those two fields are
  pinned, while the project `uuid`, the `entries` array and the limits object are still read
  repeatedly by pre-existing planner logic. What the two share is a **plain, stable,
  decoded-input** assumption (the documented contract of both planners), not a snapshot: no
  adversarial-JS-object safety is claimed, and no Unicode/case-fold, symlink, race or
  containment safety follows.

### H.2 Assessment

| Option | Why it cannot be named |
|---|---|
| ZIP + yauzl 3.4.0 | Only candidate with executed Node evidence (§3.3 answered, seekable-stage caveat), but one §3.2 rejection (a per-entry multi-disk claim) is unobservable through the public API and a custom parser is off the table; the H.1 conflict; ZIP64-over-cap unexercised; R1/R2/R3/R5/R7 need a manifest layer that does not exist |
| TAR-style | Uncompressed avoids §7.2 ratio checks (§5.5's conditional fallback), but no Node reader evidence at all; P31's case H ran **four configurations, not four Node TAR readers** — Python `tarfile` under its default/trusted filter, Python `tarfile` with `filter='data'`, GNU tar 1.35 and BusyBox tar — and showed *divergence* (symlink, hardlink and fifo kept by some configurations and refused by others; setuid mode kept by trusted Python and stripped by the other three; directory modes 0700/0775/0755), while no device node was extracted by any of them (mknod refused for that uid, so that row shows no policy refusal at all) and no demonstrated disagreement on **every individual** R8 requirement was established; §3.2 chose ZIP-only to avoid exactly that per-reader divergence |
| manifest + objects | No dependency and cannot express links/devices, but §G.2 says the format is "not designed here", serialization is unpinned, and `JSON.parse` misses duplicate keys (P31) |

No candidate is *shown* to meet the current contract with available evidence — and that is an
absence of evidence, not a demonstration that no format can meet it: whether any candidate can
is **not established on current evidence**. DECISION BLOCKED stands — not a tie, not a
count-based ranking; R8 and authoritative policy are unchanged.

### H.3 Proposed requirements (PROPOSED; none implemented)

- **Scope and secret exclusions.** In scope: §2's transfers — global/per-project
  `settings.json`, provider credentials, Telegram config, project identity/metadata, git
  remote, opt-in workspace files; conversation history off by default. Never exported: admin
  credentials, TOTP secret, recovery codes, sessions, base path, `PANEL_MASTER_KEY`, hook
  tokens/secrets, the audit log (one `import.applied` row).
- **Keys.** PROPOSED: source decrypts; destination re-encrypts under its OWN master key with
  the v2 AAD scope after full authentication and validation; source ciphertext is never
  copied. Not existing behaviour.
- **Ordering.** The proposed age outer stream (unimplemented, unreviewed) authenticates first;
  only then is the inner container parsed from authenticated plaintext. Nothing is trusted,
  published or applied before full age authentication AND validation — yet authenticated
  prefixes may already be in private staging and final corruption can still occur at the end.
- **Contract points.** Format id/version inside the authenticated plaintext, unknown/future
  rejected first (R1); bounded manifest read, duplicate-key rejection, fixed unknown-field
  policy, pinned serialization (R2; serialization/framing **BLOCKED**, §5.7 items 1 and 3
  reappear); strict entry↔object mapping — exactly one object per manifest entry and vice
  versa, missing/extra/duplicate rejected (R5 — object↔manifest matching still a gap); every
  logical path through `validateImportEntryPath` with ancestor-vs-file via P33/P34 (R4);
  **case-fold/collision policy UNRESOLVED** — P31 saw a case-fold collision accepted; P33 folds
  nothing; decide per target filesystem before any write; **special types and unsupported
  metadata rejected, never merely ignored** (H.1).
- **Budgets.** Caller-supplied and trusted-side only: incoming bytes, actual decoded bytes,
  entries, path bytes (`PATH_LIMITS`), manifest bytes (BLOCKED with R2), staging; declared vs
  actual, overrun a hard abort (§7.2); `ImportBudget` covers three categories. No production
  limit or free-space floor here: `.railway/railway.ts` declares `sizeMB: 500` (current
  file; live size unverified) and §7.2's proposed 512 MiB floor is a CCPX-PROPOSAL — both
  remain §G.6's OPEN sizing question. Railway resources are unchanged.
- **Staging and lifecycle.** Confidential staging (ZIP needs a seekable copy — P32 F2),
  permissions, quota, retention, crash cleanup: **OPEN**. Source snapshot consistency:
  **OPEN** — `npm run backup` covers `panel.db` only, not workspaces; size/hash TOCTOU
  unaddressed. Skip-existing exists only as the planner's `skip_existing` status; import policy
  **OPEN**. Integrity: per-object digest (R7) and truncation detection are gaps beside age
  authentication. Failure/crash: no atomicity claim (§D.3 OPEN).

### H.4 Unresolved decisions (BLOCKED/OPEN)

1. Manifest serialization, framing and format-id placement (§5.7 items 1–3 reappear) — BLOCKED.
2. §3.2 never-read vs executable-report vs R8-reject — a decision on §3.2 is required; delimited, not resolved.
3. Case-fold/collision policy — OPEN.
4. §3.2 row 4 multi-disk scope: per-entry disk-start unobservable in yauzl 3.4.0; no custom parser — OPEN.
5. Unexercised: ZIP64-over-cap, top-directory normalisation; §7.2 limits untested.
6. Staging confidentiality/sizing; CCPX↔age relationship — OPEN/unclear (§G.1, §G.6).
7. No independent review exists or was requested; §5.7 stays a DRAFT BLOCKER.

### H.5 One next synthetic slice (not started here)

One next evidence-gathering slice for the missing Node TAR evidence (§G.2 step 3) — an
experiment that can **inform** the TAR row of H.2 but does not resolve the decision:
**one isolated probe of a single Node tar reader against the six R8
entry-type rejections.** Input: byte-built ustar/pax fixtures (symlink, hardlink, device, fifo,
directory, setuid/mode) plus a regular-file control, outside the repository. Output: a per-type
reject/accept table with independently computed expectations and that reader's §3.3 answers.
Tests: one assertion per type plus the control, caps enforced before any payload read, audit
and source size recorded. Constraints: no repository change, no pinned dependency, no real
data, no §5.7 edit. Even a successful probe cannot by itself resolve the separate ZIP §3.2
policy/metadata conflicts (H.4 items 2 and 4), the manifest specification (H.4 item 1), the
age/CCPX relationship (H.4 item 6) or the security gate. Not started here.

---

*End of draft. DRAFT — UNREVIEWED — NOT IMPLEMENTATION-READY. Not an amendment to any
approved contract. It confers no compatibility, security, durability, deployment or
implementation-readiness claim, and it does not alter `docs/PORTABILITY.md` §5.7.*
