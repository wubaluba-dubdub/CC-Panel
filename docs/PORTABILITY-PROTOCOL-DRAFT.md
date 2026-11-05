# Portable Export/Import Protocol — Consolidated Draft

> **DRAFT / UNREVIEWED / NOT IMPLEMENTED**
> This document is a consolidated, review-ready design draft for the M2.4 portable
> export/import protocol. It is **not** a production specification, **not** a security
> certification, and **not** permission to implement, deploy, or use a real encrypted
> envelope. The existing `docs/PORTABILITY.md` §5.7 DRAFT BLOCKER remains authoritative
> and unchanged. No code increment may bypass that blocker by renaming prototype code as
> production. Independent expert review is required **before** handling sensitive real
> backups or production data.

---

## 0. Document status and scope

This draft resolves or explicitly labels the technical contradictions identified in
P6, P7, P11 and P12. It does **not** add runtime helpers, toy frame experiments, or
disconnected proposals. Where a design cannot be specified reliably, it is marked
**BLOCKED** with a precise reason and the smallest next decision, test or review.

All numeric examples distinguish bytes from MiB correctly (1 MiB = 1,048,576 bytes).
All base64url fields are unpadded RFC 4648 §5 unless stated otherwise. All multi-byte
integers are big-endian. All JSON is UTF-8.

Existing repository facts are labeled **[FACT]**. Candidate decisions are labeled
**[PROPOSAL]**. Open questions requiring human review are labeled **[UNRESOLVED]**.
Items that cannot proceed safely are labeled **[BLOCKED]**.

---

## 1. Scope and staged delivery

| Phase | Deliverable | Entry criteria | Status |
| :--- | :--- | :--- | :--- |
| 0 | Spec finalization: resolve §5.7 blocker items 1–3 | Human review of serialization, AAD, manifest framing | **BLOCKED** on human review |
| 1 | Header codec only: serialize, parse, fingerprint, wrap-AAD, field validation | Phase 0 complete; §5.7 items 1–2 re-marked resolved | Not started |
| 2 | Frame reader/writer, manifest accumulator, footer verification | Phase 1 tests pass | Not started |
| 3 | KDF integration, AES-256-GCM wrap/unwrap, failure category separation | Phase 2 tests pass | Not started |
| 4 | Export service, import staging extraction, verify-before-apply, retention sweep | Phase 3 tests pass | Not started |
| 5 | Routes, audit events, step-up gates, UI, EXPECTED_ROUTE_TREE, notification-rules.ts | Phase 4 integrated | Not started |
| 6 | Railway staging acceptance: end-to-end round-trip, resource monitoring | Phase 5 deployed to staging | Not started |

Each phase is a separate code increment. Splitting delivery is not a change in final
requirements. No phase proposes actual public actions before permissions and audit
controls exist. Phases 4–6 remain unbuilt. Phase 0 is blocked.

---

## 2. Header proposal

### 2.1 Canonical JSON serialization [PROPOSAL]

Resolves §5.7 blocker item 1. This is **not** RFC 8785 and **not** `JSON.stringify`.

1. Keys sorted lexicographically by UTF-8 codepoint at every nesting level.
2. No whitespace outside string values: no indentation, no spaces after colons or
   commas, no trailing newline.
3. Strings encoded as UTF-8 bytes. Non-ASCII policy: **[UNRESOLVED]** — literal UTF-8
   or `\uXXXX` escaping must be pinned. P7 demonstrated these produce different byte
   lengths and fingerprints (e.g., `"café"` = 16 bytes literal vs 20 bytes escaped).
   The ASCII-only restriction used in P7's experiment avoids this ambiguity but
   prevents non-ASCII in `sourceInstallId` and `panelVersion`.
4. Numbers: integers without decimal point or exponent. This format uses only integers.
5. Booleans: lowercase `true`/`false`. Null: lowercase `null`.
6. Duplicate keys: **PROHIBITED**. Detection strategy: **[UNRESOLVED]** — byte-equality
   gate (P7) vs dedicated pre-parse scanner. P12 A1 corrected P11's stated order:
   canonical reserialization requires parsing first. Corrected validation order below.
   Byte-equality catches tested fixtures for the closed schema but does not diagnose
   why input failed and is not a general solution.
7. Unknown keys: **PROHIBITED**. Reader rejects; forward compatibility via
   `formatVersion` bumps, not silent ignoring.
8. Numeric validation: all integer fields validated against declared ranges **before**
   any allocation or KDF work. base64url fields validated against RFC 4648 §5 alphabet
   with no padding, and **canonical re-encoding must match** (catches non-zero pad bits).

Header size cap: **4096 bytes** (UTF-8 encoded canonical form). Headers exceeding this
cap are rejected as `bad_format` before KDF.

### 2.2 Validation order [PROPOSAL]

Corrected from P11 §2 (which incorrectly placed reserialization before parsing):

1. Magic bytes `"CCPX"` (4 bytes ASCII).
2. `headerLen` as big-endian u16; reject if > 4096.
3. File length >= 6 + headerLen + 32 (minimum frame).
4. Read exactly `headerLen` bytes; reject on short read.
5. Fatal UTF-8 decode; reject BOM.
6. JSON.parse into object.
7. Schema validation: known keys only, correct types/ranges, base64url format.
8. Canonical-reserialize parsed object back to bytes.
9. Compare reserialized bytes against original raw bytes; reject on mismatch.
10. Compute fingerprint = SHA-256(canonical header bytes).
11. Compute wrap-AAD = canonical header bytes with `wrappedKey` value replaced by `""`,
    then re-canonicalized. Since `wrappedKey` is the last sorted key, this produces
    deterministic bytes.
12. Validate KDF parameter bounds (§2.4) **before** any KDF-sized allocation.
13. Derive wrapping key via Argon2id and unwrap data key.

Steps 1–11 are pre-KDF. Step 12 is pre-allocation. Step 13 is the first expensive
operation.

### 2.3 Wrap-AAD transformation [PROPOSAL]

Resolves §5.7 blocker item 2. AAD bytes = canonical serialization of header object
with `wrappedKey` value replaced by `""` and re-canonicalized. Writer computes AAD
the same way **before** writing: serialize AAD form first, wrap key, then serialize
full form. Fingerprint = SHA-256(on-wire header bytes). Both fully derivable from the
spec alone. Cite: PORTABILITY.md §5.1 states "AAD = the header bytes" with wrappedKey
emptied; this proposal pins the exact transformation.

### 2.4 KDF parameters and bounds [PROPOSAL]

| Parameter | Floor | Cap | Unit | Notes |
| :--- | :--- | :--- | :--- | :--- |
| algo | argon2id | argon2id | — | Only accepted value |
| m | 65536 | 262144 | KiB | Refuse weaker (downgrade); refuse stronger (OOM) |
| t | 3 | 10 | iterations | |
| p | 1 | 4 | lanes | |
| salt | 16 bytes | 16 bytes | raw | Unpadded base64url (22 chars), canonical re-encode must match |
| hashLength | 32 | 32 | bytes | Fixed |

All bounds checked **before** any KDF-sized memory allocation. A header claiming
m = 4 GiB is refused at step 12 without allocating. A header claiming m = 8 is refused
as downgrade attack. These are request-level bounds; they do **not** guarantee
process-level OOM safety (§4).

### 2.5 Wrapped-key encoding [PROPOSAL]

On-wire format: `"<nonce>.<ciphertext>.<tag>"` where each component is unpadded
base64url:

| Component | Raw bytes | Base64url chars | Notes |
| :--- | :--- | :--- | :--- |
| nonce | 12 | 16 | AES-GCM nonce |
| ciphertext | 32 | 43 | Wraps 32-byte data key |
| tag | 16 | 22 | AES-GCM authentication tag |

Total on-wire: 83 bytes (81 chars + 2 dots). Each component validated independently
for length and canonical base64url encoding (re-encode must match) **before**
concatenation is accepted. Empty `wrappedKey` (`""`) is valid **only** for AAD
computation; on-wire headers with empty `wrappedKey` are rejected.

### 2.6 Failure categories [FACT + PROPOSAL]

Mutually exclusive, checked in order (from PORTABILITY.md §5.2):

| Category | Trigger | Phase |
| :--- | :--- | :--- |
| `bad_format` / `corrupt` | Steps 1–9 fail (magic, length, UTF-8, parse, schema, canonicality) | Pre-KDF |
| `bad_format_version` | `formatVersion` > ours | Pre-KDF |
| `bad_schema_version` | `schemaVersion` > ours | Pre-KDF |
| `kdf_operational_error` | Argon2 resource error or invalid params within accepted range | KDF |
| `passphrase_or_header_authentication_failed` | Step 13 GCM tag mismatch | Unwrap |
| `frame_or_content_integrity_failed` | Post-unwrap frame/tag/manifest/footer failures | Post-unwrap |

A wrong passphrase, an edited header, and a tampered wrappedKey ciphertext/tag all
produce the same GCM tag mismatch and share the combined category. Do not claim to
distinguish them. Post-unwrap failures are **never** reported as auth failures.

### 2.7 P6/P7 defects addressed

- P6 salt `BBBBBBBBBBBBBBBBBBBBBB` is **noncanonical** (re-encode yields
  `BBBBBBBBBBBBBBBBBBBBBA`). P7 Vector 2 used the corrected salt. P7 Vector 2
  wrappedKey ciphertext and tag components were also verified noncanonical by P12 A2
  (non-zero pad bits). P7 Vector 2 is **not** a valid on-wire header example.
- P6's two empty-wrappedKey header examples are AAD-shaped objects, not complete
  authenticated on-wire headers. They must not be repeated as valid final headers.
- P6 marked "independent crypto vector review" as DONE; P7 corrected this to UNRUN.
  P7 vectors demonstrate byte reproducibility only, not cryptographic interoperability.

---

## 3. Frame and manifest candidate

### 3.1 Frame byte layout [PROPOSAL]

All multi-byte integers big-endian.

| Offset | Size | Field | Notes |
| :--- | :--- | :--- | :--- |
| 0 | 4 | plaintextLen | u32 BE. ≤ min(header.frameBytes, 16777216). Validated BEFORE allocation |
| 4 | 1 | frameType | 0x00 = DATA, 0x01 = MANIFEST, 0xFF = FOOTER. Validated BEFORE plaintext action |
| 5 | 4 | sequenceNum | u32 BE. Zero-indexed, strictly monotonically increasing |
| 9 | 12 | nonce | HMAC-SHA256(dataKey, `"ccpx1:<installId>:<createdAt>:<typeLabel>:<seq>"`)[0..12] |
| 21 | var | ciphertext | Exactly plaintextLen bytes |
| 21+var | 16 | tag | AES-256-GCM authentication tag |

Hard cap: plaintextLen ≤ 16,777,216 (16 MiB) independent of header.frameBytes,
enforced before allocation. Sequence overflow (seq > 0xFFFFFFFF or increment would
overflow u32) is rejected. Writer refuses to create exports requiring more frames than
u32 can represent.

### 3.2 AAD construction [PROPOSAL]

Per frame (UTF-8 bytes):
`"ccpx1:<sourceInstallId>:<createdAt>:<typeLabel>:<sequenceNum>"`

where typeLabel ∈ {"data", "manifest", "footer"} matching frameType. This binds the
exact header identity (installId + createdAt), frame type and sequence number into the
authenticated data. Authentication binding requires that the data key unwrap
authenticated against the exact header bytes (§2.3); without that, AAD strings alone
cannot prevent cross-header frame substitution.

### 3.3 Nonce lifecycle [PROPOSAL]

Nonce = HMAC-SHA256(dataKey, label)[0..12]. Uniqueness guaranteed by construction:
- Each export generates a fresh random 32-byte data key (§5.1 of PORTABILITY.md).
  Different exports never share a data key, so nonce reuse across exports is impossible.
- Within one export, seq is strictly monotonic and typeLabel differs between
  DATA/MANIFEST/FOOTER at the same seq, so (key, nonce) pairs are unique.
- Sequence overflow is rejected (§3.1).

### 3.4 Reader state machine [PROPOSAL]

Resolves P12 A3 missing/contradictory transitions.

| State | Frame Type | Action | Next State |
| :--- | :--- | :--- | :--- |
| EXPECT_DATA | 0x00 DATA | Decrypt, verify tag, emit plaintext | EXPECT_DATA (seq++) |
| EXPECT_DATA | 0x01 MANIFEST | Decrypt, verify tag, begin accumulation | EXPECT_MANIFEST (seq++) |
| EXPECT_DATA | 0xFF FOOTER | FAIL: footer before manifest | FAILED |
| EXPECT_DATA | other | FAIL: unknown frame type | FAILED |
| EXPECT_MANIFEST | 0x01 MANIFEST | Decrypt, verify tag, accumulate | EXPECT_MANIFEST (seq++) |
| EXPECT_MANIFEST | 0xFF FOOTER | Decrypt, verify tag, parse footer payload, verify manifest digest & totals | EXPECT_FOOTER |
| EXPECT_MANIFEST | 0x00 DATA | FAIL: data after manifest started | FAILED |
| EXPECT_MANIFEST | other | FAIL: unknown frame type | FAILED |
| EXPECT_FOOTER | any | FAIL: only one footer allowed | FAILED |
| (implicit) | EOF | If state == DONE → success; else FAIL | DONE or FAILED |
| DONE | any byte | FAIL: trailing data after footer | FAILED |
| FAILED | any | Terminal; no further processing | FAILED |

Zero DATA frames: **permitted** if manifest has entries (settings-only export). An
entirely empty archive (no data, no manifest entries) is structurally valid but
semantically useless; **[UNRESOLVED]** whether to reject.

Only successful FOOTER tag verification authenticates the stream. EOF alone does
**not** authenticate anything.

### 3.5 Manifest framing [PROPOSAL]

Resolves §5.7 blocker item 3. Manifest occupies one or more consecutive MANIFEST
frames (type 0x01), each independently authenticated with its own sequence number.
Payload encoding: **[UNRESOLVED]** — NDJSON (one entry JSON object per line) for
incremental parsing, or single JSON document split across frames. FOOTER frame
(type 0xFF) carries:

| Field | Type | Notes |
| :--- | :--- | :--- |
| manifestDigest | 32 bytes raw | SHA-256(concatenated manifest plaintext) |
| manifestByteLen | u32 BE | Total manifest plaintext bytes |
| entryCount | u32 BE | Total manifest entries |
| headerFingerprint | 32 bytes raw | SHA-256(header bytes), binds stream to exact header |

Reader verifies digest and totals **after** FOOTER decryption succeeds, **before**
processing entries. Large manifests split across multiple MANIFEST frames; each
bounded by plaintextLen cap.

### 3.6 Manifest entry and total caps [PROPOSAL + BLOCKED]

| Cap | Value | Notes |
| :--- | :--- | :--- |
| Per-entry canonical JSON | **BLOCKED** | P6 proposed 256 bytes; P12 A4 proved this excludes even one 4096-byte path (~4,228 bytes needed). Revised 4,352-byte cap proposed but unresolved |
| Total manifest bytes | 16,777,216 (16 MiB) | Enforced incrementally before full accumulation |
| Entry count | 100,000 | From PORTABILITY.md §7.2, unchanged |
| Path length | 4,096 bytes UTF-8 | Per entry, from §7.1 |
| Path component | 255 bytes | Per component, from §7.1 |

**Design tension (honest assessment):** The 16 MiB total cap admits 100,000 typical
short-path entries (~120 bytes each = 11.44 MiB) but only ~3,855 worst-case 4096-byte
path entries (~4,352 bytes each). Both limits enforced independently; whichever is
reached first wins. If 4096-byte paths must be supported at 100,000 count, the total
cap must rise to ~415 MiB or the entry-count cap must fall to ~3,855. This is
**[BLOCKED]** pending product decision.

Memory honesty: bounded frame buffers alone do **not** prove O(1) overall memory.
Duplicate/collision detection requires storing seen paths, which grows with entry
count. At 100,000 entries with average 60-byte paths, this is ~6 MiB plus hash table
overhead. Caps must be enforced **before** allocating decompression buffers, invoking
KDF (already done at header stage), performing filesystem writes, or building full
in-memory entry collections.

---

## 4. Resource and security model

### 4.1 Cheap validation before expensive work [PROPOSAL]

Every cap in §§2–3 is validated **before** any KDF invocation, attacker-sized
allocation, decompression, or filesystem write. The validation order in §2.2 ensures
that a malicious header claiming extreme parameters is rejected at step 12 without
allocating.

### 4.2 Request caps vs process memory [PROPOSAL]

The 256 MiB KDF cap and 16 MiB frame cap are **request-level bounds**. They do
**not** guarantee process-level OOM safety because:

- Concurrent requests: two simultaneous imports each allocating 256 MiB for KDF
  demand 512 MiB. No concurrency limiter or global memory budget exists.
- Library overhead: Argon2 implementations allocate internal buffers beyond the
  requested memory cost.
- Process-level OOM: other allocations (manifest accumulation, frame decryption,
  JSON parsing, TLS, HTTP) consume memory concurrently.
- Railway behavior: actual instance sizes, swap behavior and OOM kill thresholds
  are unmeasured. P11's assertion that insufficient resources produce
  `kdf_operational_error` is untested.

These limits are **provisional**. Railway acceptance testing (Phase 6) must measure
actual RSS, concurrent import behavior and OOM thresholds before they can be
considered validated.

### 4.3 Streaming and total memory [PROPOSAL]

Export and import stream file bytes into/from frames; a 4 GB workspace never exists
in memory in either direction. Manifest accumulation is bounded by the 16 MiB cap.
Frame decryption buffers are bounded by the 16 MiB hard cap. Declared sizes are
checked against reality during inflation; a declared size that under-states reality
is a hard abort.

### 4.4 Path validation vs containment [FACT + PROPOSAL]

Lexical validation (PORTABILITY.md §7.1) runs on manifest entries **before**
extraction. Filesystem containment (`resolveInProject` from FILES.md §2) runs on
**every** write destination **after** extraction, using `realpath`. Lexical
eligibility is **not** containment, **not** secret-protection exemption, and **not**
race protection. Existing path lexical validators alone are not containment or race
protection; the resolve-and-contain step must verify before any actual extraction/use.

### 4.5 Sensitive files [FACT]

`.env` files are classified as CREDENTIAL per IMPORT.md §5.5 and quarantined.
Backups and staging directories may contain sensitive files until swept (§5). Treat
all staged and backed-up workspaces as potentially containing credentials.

---

## 5. Recovery and data safety

### 5.1 Non-destructive first-release restrictions [PROPOSAL]

First release supports **skip-by-default** for existing UUIDs only. Overwrite and
import-as-copy require explicit per-project opt-in from the dry-run UI. No global
overwrite switch.

### 5.2 Overwrite recovery [BLOCKED]

For any overwrite operation, the following must be reviewed and tested **before**
implementation:

- **Durable journal**: no rollback journal exists today. Sweep-based orphan cleanup
  is **not** full recovery.
- **Crash-phase recovery**: P7 Part B demonstrated that after a simulated crash
  between rename(2) and DB commit: (a) filesystem holds NEW workspace at project
  path, (b) DB still references ORIGINAL path with stale status, (c) backup
  directory retains sensitive files (.env sentinel survived). The sweep removes
  orphaned directories but does **not** reconcile DB state. If the crash left the
  DB pointing to a path that now holds different content, the sweep removes the NEW
  content while the DB still references the OLD path (which no longer exists):
  data loss plus dangling DB row.
- **Same-filesystem assumptions**: rename(2) is atomic only on the same filesystem.
  If `/data/projects` spans mount points (overlayfs, bind mounts in containers),
  rename may fall back to copy+delete, which is not atomic. No precondition check
  exists.
- **SQLite transaction boundary**: DB commit durability depends on WAL journaling
  and fsync behavior. Railway volumes may have varying fsync guarantees. No test
  verifies crash-after-WAL-write-but-before-fsync consistency.
- **Concurrency control**: no single-writer coordination exists. Concurrent import
  attempts could race on staging tokens or rename targets.
- **fsync semantics**: unverified on Railway.

**BLOCKED** until a durable recovery protocol addressing all six items above is
designed, reviewed and tested. No unsupported assertions about atomicity, power-loss
durability, provider volume guarantees or safe manual deletion.

### 5.3 Cleanup retention and secrets [FACT + PROPOSAL]

Retention sweep (PORTABILITY.md §10): `.import-*` and `.replaced-*` directories
older than 7 days are deleted. During the 7-day window, backup directories may
contain credentials. Operator warned that interrupted overwrite may leave sensitive
files in `.replaced-` directories until sweep runs. Safe cleanup without claiming
complete recovery: retention sweep deletes aged directories; operator can manually
inspect and delete earlier via CLI if needed.

---

## 6. Evidence and actual next implementation

### 6.1 Evidence by source

| Source | Evidence | Limitations |
| :--- | :--- | :--- |
| P6 Part A | Entry path rule corrections committed (4564c63) | Docs only |
| P6 Part B | Proposed canonical serialization, frame format, manifest limits, synthetic vectors | PROPOSED/UNREVIEWED; salt defect; Vector 2 noncanonical |
| P7 Part A | Cross-language canonical serialization reproducibility (17 gate tests PASS) | Serialization only; no KDF/GCM/frames |
| P7 Part B | Recovery counterexample: sweep-only cleanup insufficient | Synthetic fixture; not real crash/fsync test |
| P7 Part C | P6 review corrections (5 items) | Problems identified, not fixed |
| P9 | buildImportPlanFoundation utility with experimental maxProjects ≤ 1000 | Metadata collection only; not export/import |
| P11 | Staged implementation plan; header/frame/manifest/recovery proposals | Planning only; no code |
| P12 Part A | 7-item targeted review correcting P11 claims | Review only |
| P12 Part B | 21-assertion synthetic frame safety probe (all PASS) | Toy model; fixed test keys; not production format |
| P13 | Integration test connecting collector to planner; target UUID ceiling 1000 | Test-only; file-backed temp SQLite with reconstructed DDL; not actual migration coverage |

### 6.2 P12 actual limits

- Fixed test key reuse across fixtures (TEST_KEY_A, TEST_KEY_B); not production key
  lifecycle.
- Used SHA-256(key || aad) pattern in toy model, **not** HMAC. P12's probe is an
  educational demonstration, not a cryptographic reference.
- Length not explicitly included in AAD in the toy model.
- Overflow test only checks sequence mismatch, not u32 arithmetic overflow behavior.
- No complete production security proof.

### 6.3 P13 precise scope

- Source/target collector and planner were joined **only inside the integration test**.
- Fixture is file-backed temp SQLite with reconstructed DDL from migration 012,
  **not** actual migration harness invocation.
- Row count assertions alone do not prove full rows/inputs unchanged.
- Excluded markers (FAKE_EXCLUDED_*) are asserted in collected source metadata but
  not in serialized plan output.
- Existing unit tests (not the new integration test) cover invalid/duplicate target
  identities.
- Full-suite result was reported PASS (1626 tests, 280.21s). No separate targeted
  `projects.test.ts` result was listed.

### 6.4 What is not claimed

No synthetic framing experiment is repeated here. No full app test is rerun. Existing
blocks and docs remain untouched. This section does not repeat evidence already cited
in §§2–5.

---

## 7. Actionable implementation readiness matrix

| Blocker | Remaining decision | Demonstrable test/review | Next code increment after resolution |
| :--- | :--- | :--- | :--- |
| §5.7 item 1: JSON serialization not pinned | Confirm canonical algorithm (§2.1); pin non-ASCII policy | Human review of §2.1; unit tests against P7 golden vectors | Phase 1: header codec |
| §5.7 item 2: AAD not fully specified | Accept wrap-AAD derivation (§2.3) | Human review of §2.3; unit tests for AAD computation | Phase 1: header codec |
| §5.7 item 3: large-manifest framing not specified | Accept multi-frame NDJSON + footer (§3.5); resolve per-entry cap vs path length (§3.6) | Human review of §3.5–3.6; manifest accumulator tests | Phase 2: frame reader |
| Duplicate-key detection strategy | Byte-equality gate vs dedicated scanner (§2.1) | Adversarial test table with escaped-key duplicates | Phase 1: header codec |
| Empty wrappedKey on-wire validity | Explicitly reject on-wire; permit only for AAD (§2.5) | Unit test for empty wrappedKey rejection | Phase 1: header codec |
| Naming/version strategy | Whether revised manifest/footer changes formatVersion, AAD literal, or magic/extension | Decision before any user file exists | Phase 1: header codec |
| Overwrite recovery | Durable journal, crash-phase recovery, same-fs verification, fsync boundaries, concurrency control (§5.2) | Crash restart tests; fsync verification; reconciliation protocol | Phase 4: export/import service |
| Railway resource validation | Measure actual RSS, concurrent import OOM thresholds, KDF operational behavior | Phase 6 deployment with monitoring | Phase 6: Railway acceptance |
| Independent expert review | Cross-implementation header/manifest vector set reviewed by someone who did not write the serializer | Expert review before production | Before Phase 4 |

**Most valuable next implementable task consistent with §5.7 blocker:** Phase 1
header codec (`src/server/portable-envelope.ts` + `tests/unit/portable-envelope.test.ts`),
scoped to serialize, parse, fingerprint, wrap-AAD derivation and field validation.
No KDF, no unwrap, no frames, no filesystem, no network, no DB. Entry criteria:
human approval of §2.1 canonical serialization, §2.3 wrap-AAD derivation, non-ASCII
policy decision, duplicate-key strategy decision, and §5.7 items 1–2 re-marked
resolved in docs.

No code increment may bypass the §5.7 DRAFT BLOCKER by renaming production envelope
code as a prototype. Passing automated tests against synthetic vectors does not
constitute expert review or lower the blocker.