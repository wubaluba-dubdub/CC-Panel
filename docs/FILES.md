# The project file browser (R4)

**As built in M2.3 — this file describes the code in this tree, section by section, and every
claim below is checkable against it.** Satisfies R4: for each project,
browse its files, download any file, edit any file in the panel, upload new files, plus
create, rename and delete — **all confined to one project's workspace.**

Implementing and test files, as they exist now:

| | Files |
| :--- | :--- |
| server | `src/server/utils/contain-path.ts` (§2), `src/server/services/files.service.ts` (§2, §4, §5, §7), `src/server/routes/files.ts` (§3, §8) |
| client | `src/client/lib/files.ts`, `src/client/pages/files/FileBrowser.tsx`, `src/client/pages/files/FileEditor.tsx` (§4, §5, §6) |
| tests | `tests/unit/contain-path.test.ts`, `tests/unit/files.service.test.ts`, `tests/unit/files-client.test.ts`, `tests/integration/files.test.ts`, `tests/integration/files-adversarial.test.ts`, `tests/integration/m23-ui.test.ts` |

Related: [`PORTABILITY.md`](./PORTABILITY.md) §7.1 and [`IMPORT.md`](./IMPORT.md) §3, both of
which share §2's containment function — **there is one implementation and one adversarial test
table, and a second one is not acceptable**. R8's import is the caller that needs it most: it
walks a tree of somebody else's paths rather than one path from a request.
[`SECURITY.md`](./SECURITY.md) for the response headers this relies on.

---

## 1. The shape

One project, one root: `/data/projects/<uuid>/workspace`. Everything the operator can reach
is under it, and everything is addressed by a path relative to it.

`claude-home/` sits **beside** the workspace, not inside it, and that is on purpose: the
per-project `CLAUDE_CONFIG_DIR` holds the generated `settings.json` with a plaintext API key
in it (M2.6 in [`PLAN.md`](../PLAN.md) §*Storage and leak surface*), so keeping it outside
the root means containment already excludes the stored credentials without a second rule to
remember. It is also outside the operator's git repository, which is the other half of the
same decision.

---

## 2. The containment function is the whole feature

**One function, in one file — `src/server/utils/contain-path.ts` — that every route must
call before any I/O:**

```
resolveInProject(root, userPath, intent) -> { absolute, relative }, or throws PathEscape
  1. validateRelativePath(userPath): the syntactic rules below, with no filesystem call
  2. lstat the root — a real directory, never a symlink — then realpath it exactly once
  3. lstat each component in turn from that resolved root: a symlink at ANY component,
     intermediate or final, is refused; the first missing component ends the walk
  4. realpath the deepest existing prefix and assert it is inside the resolved root
  5. the root itself: allowed for `intent === 'list'`, refused (`root_not_allowed`) otherwise
  6. return the absolute path (a missing tail appended as given) and the relative one
```

Step 1 runs first precisely so it touches no filesystem: a traversal is refused without even
revealing whether the root exists. There is no textual `resolve()` step, and that is
deliberate — `.` and `..` are already refused as components in step 1, so they never reach the
kernel. What step 3 is for is `workspace/link/../../panel.db` when `link` is a symlink: the
walk `lstat`s every component that exists instead of following it, so the link is refused on
the way rather than being normalised over. Step 4 is the half that is easy to leave out and is
what catches a directory component swapped for a symlink between that walk and the return —
whenever its target resolves outside the root (the narrower window this leaves open is
[Residuals](#residuals)). For a path
being **created**, the deepest existing prefix is realpath'd (step 4) and the new components
are checked syntactically only — a file cannot be created through a symlink whose target is
outside.

Syntactic rejections, before any filesystem call: absolute paths; any component equal to `..`
or `.`; empty components; NUL and C0/C1 control characters; backslashes; a component with a
leading or trailing space, or a trailing dot — a **leading** dot is allowed, because
`.gitignore`, `.env.example` and `.claude/settings.json` must be openable; a path not equal to
its NFC normalisation; a component over 255 **bytes**, a path over 4096 bytes, or a path of
more than 64 components (§5).

**Bytes, not characters.** `ext4`'s limit is 255 bytes and a Persian filename is two bytes
per character, so a 200-character name that looks fine in the UI is 400 bytes and fails at
the kernel. The upload dialog counts bytes.

**And symlinks are refused outright, not merely resolved — at any component of the path.** A
symlink is refused whether it is the final component or an intermediate directory, and
whether its target is inside the root or outside it: following one means the panel's notion of
"a file" and the filesystem's can diverge later, a listing has no reason to cross into a
symlinked directory, and no operator need here is served by a real path that does not answer
it. A symlink is still *listed*, marked as one — and the refusal covers every intent, so it is
not readable, writable, downloadable or removable (`DELETE` is `403 symlink_refused` too; the
service test asserts all ten operations against one link — list, read, download, write, create,
upload, mkdir, both directions of rename, and remove).

### The adversarial list, and the test file that runs it

`tests/integration/files-adversarial.test.ts` walks this table over real HTTP — every cell
through every route that takes a path — and `tests/unit/contain-path.test.ts` walks it against
the function directly.

Each case asserts **nothing was read and nothing was written**, not merely that an error was
raised:

| Input | Why it is in the list |
| :--- | :--- |
| `../../panel.db`, `../../../etc/passwd` | the base case |
| `%2e%2e%2f`, `%252e%252e%252f` | Fastify decodes the path once; a route that decodes again gets `..` back |
| `....//`, `..;/`, `.../` | normalisers that strip `../` once, or treat `;` as a separator |
| `/etc/passwd`, `C:\Windows\win.ini` | absolute, both flavours |
| `~`, `~/.ssh/id_ed25519` | `~` is not expanded by `resolve()`, so this must fail as a *missing file named `~`*, never as a home-directory read |
| `a\x00b`, `a\nb`, `a\x1b[2Jb` | NUL truncation in a C consumer; a newline in an audit row; an escape sequence in a name the panel prints |
| `dir\..\..\panel.db` | `\` is a legal Linux filename byte and a separator to a Windows client |
| a symlink inside the workspace pointing at `/data/panel.db` | the database, the account, the audit log. R8 is how one gets there: a ZIP or a clone can create it, which is why [`IMPORT.md`](./IMPORT.md) §3.2 and §4.3 stop either from making a symlink at all |
| a symlink inside the workspace pointing at `/etc/passwd` | the host |
| a symlink inside the workspace pointing at `../claude-home/settings.json` | the plaintext API key, one directory up |
| a **symlinked directory** whose target is outside | every path *under* it is textually contained and physically is not |
| `sub/link/../../../panel.db` where `sub/link` is a symlink | safe on its own, escapes after normalisation — the case step 3 exists for |
| a hardlink to `/data/panel.db` | `realpath` cannot see a hardlink, so the rule is the file's own link count: a regular file with `st.nlink > 1` is refused for the editor read and for the download — 403 `path_refused`, decided on the `O_NOFOLLOW` descriptor's `fstat` and before a byte is read, never by stat'ing the path again. Writes are *not* refused: the atomic tmp+rename replaces the directory entry and never writes through the link, so the other name keeps its bytes. Two names both inside the workspace are refused the same way — the rule is the count, not the target's location. The accepted cost is that files pnpm hardlinks into `node_modules` cannot be opened in the panel. |
| a path that is exactly `root` | must be allowed for a listing and refused for a write |
| a 300-byte Persian component | the byte-vs-character rule above |

---

## 3. Downloads are always an attachment

**As built** — `GET /api/projects/:uuid/download?path=`, `src/server/routes/files.ts`. The
route sets exactly four headers, then hands the stream over as the body:

| Header | Value |
| :--- | :--- |
| `Content-Type` | `application/octet-stream` **regardless of the real type** |
| `Content-Disposition` | `attachment; filename="…"; filename*=UTF-8''…` — `contentDisposition()` in the route: the ASCII half replaces every byte outside `0x20–0x7E` (and the three that could end the quoted string) with `_`, the `filename*` half is RFC 5987 escaped byte-wise, so a Persian filename survives in full |
| `Cache-Control` | `no-store` |
| `Content-Length` | the file's size, read off the file while it is hashed, so the header cannot disagree with the bytes that follow |

`X-Content-Type-Options: nosniff` and the `default-src 'none'` CSP are global and are not set
here; `tests/integration/files.test.ts` asserts the whole set on one response.

**A download is a browser navigation, never a buffered fetch.** Every Download control is an
`<a href>` onto the URL `fileDownloadUrl()` builds — the client never reads a file into a
`Blob` — so the browser receives and saves the response, and `Content-Disposition` is never
re-created on the client. A `GET` mutates nothing, so such a navigation is answered
identically whether or not it carries a CSRF header or an `Origin` one.

The file is opened `O_NOFOLLOW` after containment, the link-count rule of §2 is checked on
that descriptor, and the bytes are hashed over it before the stream starts — so the row
written to the audit log (`file.downloaded`: project uuid, path, bytes) describes the bytes
being sent, and an unrecorded download never begins. There is no size cap and no binary rule
on this route: a download is how a 40 MB file leaves the panel.

**Why:** serving a workspace's `.html` inline, on the panel's own origin, is stored XSS with
access to the session — the operator's repository is full of files they did not write, and
one of them only has to be a page. `default-src 'none'` reduces what such a page could do,
but `attachment` is the actual fix: the browser never renders it as a document on this
origin.

### Image preview, and a correction worth recording

Preview does **not** need a CSP change. The shipped policy is `img-src 'self' data:`, so a
same-origin image would load today; what stops preview is the panel's own download policy
above, not the CSP.

There are two ways to add preview later and they differ in exactly the way that matters:

1. **A preview route that sends the real image MIME type** — needs no CSP change, and is the
   dangerous one: the panel would be labelling bytes it did not write as a renderable type on
   its own origin, with `nosniff` as the only thing between an allowlist mistake and an
   inline document.
2. **Fetch the bytes under the attachment policy and render from a client-side `blob:` URL** —
   needs `img-src 'self' data: blob:`, and is the safe one: the panel never labels workspace
   bytes as anything but `application/octet-stream`, and the decode happens in the image
   decoder with no document context.

So preview is a later, deliberate decision, and if it is taken the answer is (2) — the option
that *does* change the CSP. Not something to slip in with a MIME lookup table.

---

## 4. The agent and the operator edit the same files

This is a real conflict in this product, not a theoretical one: the whole point is that an
agent is working in the tree the operator is looking at. It is the first two hazards from
[*the same project*](../PLAN.md#the-same-project-a-correctness-hazard-not-a-capacity-one)
minus the git index lock, and it does **not** get the one-agent-per-project lock — the
operator is not a second agent, and a panel that refuses to open a file because an agent is
running cannot be used for the thing it exists for.

**Optimistic concurrency, using the mechanism that already exists for it:**

- `GET` of a file returns `ETag: "sha256-<hex>"` — a strong validator over the bytes the
  client actually loaded.
- `PUT` must carry `If-Match` with that value. The server hashes the file on disk and
  compares; a mismatch is **`412 Precondition Failed`** with `{ "code": "stale_version" }`
  and the write does not happen. A `PUT` with no `If-Match` is `428 Precondition Required` —
  never an unconditional overwrite.
- The UI's conflict screen is what a `412` opens, in `src/client/pages/files/FileEditor.tsx`:
  one `GET /file` reads the version now on disk, then **two read-only panes** are put side by
  side — "Your version (not saved)" and "Version on disk now" — and exactly **three choices**
  are offered:
  1. **Use the disk version** — the disk text and its `ETag` become what is loaded, and the
     editor is clean again.
  2. **Save mine over the disk version** — a `PUT` carrying *the `ETag` the comparison is
     showing*, so the version the operator has just read is the version replaced; no re-read
     sits between the decision and the write. A second `412` (the agent moved again) re-enters
     the same screen with a fresh comparison rather than retrying.
  3. **Back to editing** — the comparison closes and *nothing* moves: the text stays, the old
     `ETag` stays, so the next save is refused again.

  The panes are `readOnly`, not `disabled`, so the text stays selectable and readable by a
  screen reader. There is no merge and no silent overwrite.
- Two answers leave nothing to compare, and in **neither is an overwrite offered**:
  `404 not_found` — the file was deleted while it was being edited — offers only *Back to
  editing* and *Close*; a `406` (binary or over the editor cap) or any other read failure is
  shown as "unreadable", which adds a *Download* link so the operator can see what they would
  be replacing, and still no overwrite button. A `401` or a dropped network is not a conflict
  state at all and is reported like any other failed request.

A digest rather than mtime-and-size: mtime has second granularity on some filesystems and is
preserved by `git checkout`, `tar -x` and `rsync -t`, so an agent rewriting a file to the
same length within one tick passes a weak validator. Re-hashing on save costs nothing at the
2 MiB editor cap below.

**Atomic saves.** Write to `.<name>.<random>.tmp` in the **same directory**, `fsync` it,
`rename` over the target, `fsync` the directory. The mode is read from the existing file and
preserved; a new file gets `0644`; **the execute bit is never set by the panel**. A
half-written `settings.json` can therefore never exist, which matters because a half-written
`settings.json` is a project whose agent will not start.

---

## 5. Limits, because `node_modules` exists

| Limit | Value | Behaviour past it |
| :--- | :--- | :--- |
| editor size | `2 * 1024 * 1024` (2 MiB), `EDITOR_MAX_BYTES` in `files.service.ts` | `406` `{ "code": "too_large_for_editor" }`. The editor says so and offers **Download** — the file is never opened. The editor is not a way to load 40 MB into a browser tab. The same constant is the route's `bodyLimit`, so a save *body* over it is `413` `{ "code": "too_large" }` instead. |
| directory listing | 1000 entries per page (`LIST_PAGE_SIZE`), cursor by name | the page ends with `nextCursor: <last name>` (`null` when complete) and the client offers *Load more*; never a recursive walk for a listing |
| upload size | `PANEL_UPLOAD_MAX_BYTES`, default 100 MiB, clamped to `[1 MiB, 2 GiB]` (§6) | `413` `{ "code": "too_large" }`, with no file and no temp file left behind |
| path depth | 64 components (`PATH_LIMITS.depth` in `contain-path.ts`) | `400` `{ "code": "invalid_path" }`, before any filesystem call |
| binary detection | a NUL byte in the first 8000 bytes (`BINARY_SNIFF_BYTES`), or bytes that are not valid UTF-8 | `406` `{ "code": "binary" }` — download only, no editor. The 8000-byte window is git's own heuristic; matching it means the panel and `git diff` agree about what is binary. |

Listings return `{ name, kind: 'file' | 'dir' | 'symlink' | 'other', bytes, mtime, mode }`
and are built from one `readdir` with `withFileTypes` plus one `lstat` per entry —
`lstat`, not `stat`, so a symlink is reported as a symlink rather than as its target.

**A directory listing never crosses into a symlinked directory** and never follows one to
compute a size. Sizes for directories are not computed at all: `du` over `node_modules` on
every listing is a listing nobody waits for.

---

## 6. Uploads: one raw `PUT` per file, not multipart

**As built:** uploads are `PUT /api/projects/:uuid/files?path=<relative>` with
`Content-Type: application/octet-stream` and the file as the raw body, streamed to a temp file
in the destination directory and renamed into place. **No multipart.**

- The destination comes from the URL and goes through §2 like every other path, so there is no
  second source of filenames. A multipart part's `filename` header is attacker-supplied,
  needs its own sanitisation, and is exactly where traversal bugs live in every other
  product's file upload.
- No `@fastify/multipart`, no busboy: one fewer dependency and one fewer parser on a route
  that accepts 100 MiB from a browser.
- Many files become many requests, which the client issues two at a time (two workers over one
  queue in `FileBrowser.tsx`) — and which gives per-file progress and per-file errors instead
  of one opaque failure at 94 %.

The resulting file is owned by uid 10001 — the uid `entrypoint.sh` drops to — because the
panel is the only writer.

### The cap: `PANEL_UPLOAD_MAX_BYTES`

Read once in `src/server/env.ts` and handed to the route by `app.ts` (routes read no env
vars): **default `104857600` bytes (100 MiB)**, **clamped to `[1048576, 2147483648]`** — 1 MiB
to 2 GiB — in whole bytes. An empty or whitespace-only value means the default; anything that
is not a whole number of bytes is a **boot failure naming the variable** rather than a silent
rounding.

The cap is enforced twice on purpose: Fastify's route `bodyLimit` answers a body in the wrong
place, and `FilesService.upload`'s `maxBytes` aborts the stream the instant its running count
passes the limit — both are the one `PANEL_UPLOAD_MAX_BYTES`. Either way the answer is
`413` `{ "code": "too_large" }`, with no file and no `.tmp` left behind.

### 201 or 200, and what the body is

`201` is a creation and `200` a replacement. Only `?overwrite=1` asks which happened: the
route runs `list` on the target (containment again) and, if something is already there,
answers `200`, else `201`. Both carry `{ "etag": "sha256-…", "bytes": n }` — the etag is what
the next overwrite must send as `If-Match`, so the client does not have to re-read the file
to learn it. Without `?overwrite=1`, an existing name is `409` `{ "code": "exists" }` before a
status could be chosen; with it, an existing file also requires `If-Match`
(`428` `{ "code": "precondition_required" }` without, `412` `{ "code": "stale_version" }` on a
mismatch).

### The Files tab does not offer replace-on-upload

An upload is sent plainly, with no `?overwrite=1` and no `If-Match`, so **a name that is
already taken comes back `409 { "code": "exists" }` and that row of the batch prints *Failed*
with "Something with that name already exists."** The reason is not oversight: an overwrite on
this route needs `If-Match` carrying the etag of the file already there — the same rule the
editor's save follows — and the file picker never reads the target, so the batch has no
validator to send and a button that could only answer `428` would be a lie. Replacing a file
an agent may be writing is the conflict screen's job (§4), where both versions are shown
first; an upload has nothing to show.

### New file is a zero-byte upload

The *New file* dialog does not have a route of its own: it sends `PUT /files?path=<name>` with
an empty `Blob`, so it is `201 { "etag": "<sha256 of nothing>", "bytes": 0 }` and the audit row
is `file.uploaded` with `overwrite: false`. A name already taken is the same `409` as any
other upload. *New folder* is the one that uses `POST /files/mkdir`.

### The name is checked before the request, and again after it

`checkName()` in `src/client/lib/files.ts` runs in the dialog and on every picked file, and
mirrors §2: NFC-normalise; for a typed name refuse any `/` or `\` (the dialog creates one
entry and must not build a path); for a browser-supplied name take the last path component
instead, because `<input type=file>` yields `C:\fakepath\photo.png` on one platform and
`/home/u/photo.png` on another; then refuse control bytes — **C0, DEL and the C1 range
`\u0080`-`\u009f`**, the set `contain-path.ts` matches — the names `.` and `..`, leading or
trailing whitespace, a trailing dot, and anything over 255 UTF-8 bytes. The client's control
set is the server's own, but it only anticipates: every name still goes to the server, which
re-checks it behind containment, so the server remains the authority and a disagreement fails
on its side.

### Timeouts

`requestTimeout` is **30 s** (`REQUEST_TIMEOUT_MS` in `src/server/app.ts`, applied to the
Fastify server), and it bounds receipt of the request — headers **and** body — not the handler.
An upload is therefore a request that must finish **end to end within 30 s**: at the 100 MiB
default that means delivering about **3.33 MiB/s (~28 Mbit/s)** continuously from the browser
to the panel. A link slower than that cannot carry a maximum-size file at all — the connection
is cut, no file and no temp file are left behind, and the batch row says *Failed*.

This is an operational limit of the shipped configuration, stated rather than worked around:
the cap and the timeout are two different knobs, so raising `PANEL_UPLOAD_MAX_BYTES` also
raises the throughput an upload needs to survive the window. No code here changes either of
them.

**What would change my mind:** a requirement to upload a whole directory tree in one action
with a browser that cannot do `webkitdirectory` + N requests, or a no-JavaScript fallback.
Neither applies: the client is an SPA.

---

## 7. Audit policy, decided rather than defaulted

**Mutations are audited. Listings and editor reads are not. Downloads are.**

| Operation | Audited | Event | Meta — exactly the keys the service writes |
| :--- | :--- | :--- | :--- |
| list, read into the editor | no | — | — |
| download (`GET /download`) | **yes** | `file.downloaded` | `projectUuid`, `path`, `bytes` |
| editor save (`PUT /file`) | **yes** | `file.written` | `projectUuid`, `path`, `bytes`, `sha256` |
| mkdir | **yes** | `file.written` | `projectUuid`, `path`, `kind: 'dir'` — a directory gets no event of its own |
| delete | **yes** | `file.deleted` | `projectUuid`, `path`, `kind: 'file'` or `'dir'` |
| rename | **yes** | `file.renamed` | `projectUuid`, `from`, `to` — the new path, not `path`, and no bytes |
| upload, and the zero-byte *New file* | **yes** | `file.uploaded` | `projectUuid`, `path`, `bytes`, `sha256`, `overwrite` |
| create (`FilesService.createFile`) | **yes** | `file.written` | `projectUuid`, `path`, `bytes`, `sha256`, `created: true` — **no route calls it**: the panel's *New file* is the zero-byte upload above, so this shape is only reachable from the service's own tests |

`tests/unit/files.service.test.ts` asserts those key sets literally — one row per operation,
`outcome: 'success'` on every one. **No failure is audited**: a refusal (a traversal, a
symlink, a hardlink, `409 exists`, a stale `If-Match`, a cap) throws before `AuditService.write`
is reached and leaves no row, so the log records what the panel did, not what was attempted.
The read paths are audited for nothing at all, including the `list` a refusal came from.

The meta is **validated before the filesystem is mutated**, not after it — the reason is the
last paragraph below. A validation failure is `400` with code `invalid_path`, and no row is
written.

Reads are excluded because they would drown a 20 000-row capped log: an editor session
browsing a repository is hundreds of reads, and trimming the log to make room for them costs
the authentication history, which is what the log is for. Downloads are the exception because
they are the **exfiltration** path and they are rare — a hundred downloads is a busy day, and
"which files left this panel" is a question worth being able to answer.

**The cost, stated plainly:** there is no record of the operator *viewing* a file. If a
session is stolen, the log will show what was changed and what was downloaded, and will not
show what was read in the editor. That is the trade, and the alternative is a log that has
forgotten last week's logins.

A path is not a secret — it is the operator's own project — but it is untrusted text, so it
goes through `AuditService`'s metadata validation like everything else, which elides a base
path and **throws** on anything credential-shaped. A file named `sk-ant-…` therefore fails the
write loudly rather than being laundered into an append-only log.

---

## 8. Endpoints

All under a **full session**, all inside the base path, all subject to the per-session rate
bucket. None are step-up gated: the workspace is the operator's own code, and demanding a
fresh TOTP code to open a file is how a panel stops being used.

| Route | Success status | Body |
| :--- | :--- | :--- |
| `GET /api/projects/:uuid/files?path=&cursor=` | `200` | `{ "entries": [{ name, kind, bytes, mtime, mode }], "nextCursor": "<name>" \| null }`; an absent `path` means the root |
| `GET /api/projects/:uuid/file?path=` | `200` | `{ "text", "etag", "bytes" }`, plus `ETag` and `Cache-Control: no-store` |
| `GET /api/projects/:uuid/download?path=` | `200` | the file's bytes under §3's headers; no JSON body |
| `PUT /api/projects/:uuid/file?path=` | `200` | `{ "etag", "bytes" }`, plus `ETag`; `If-Match` required |
| `PUT /api/projects/:uuid/files?path=` | `201` created, `200` replaced (only with `?overwrite=1` over an existing target) | `{ "etag", "bytes" }` on both |
| `POST /api/projects/:uuid/files/mkdir` | `201` | empty — no `Location`, because a path is the one thing a response never carries |
| `POST /api/projects/:uuid/files/rename` | `200` | empty; body is `{ from, to }`, both through §2 |
| `DELETE /api/projects/:uuid/file?path=` | `204` | empty; a file or an **empty** directory. A recursive delete is not offered: one mis-click on a project root is not a mistake this panel will help anyone make. |

Before any of that: no session (or a pre-session one) is `401 unauthenticated` on all eight; a
mutation without the CSRF header is `403 csrf_invalid`; a foreign `Origin` on a mutation is
`403 forbidden` (the same `Origin` on a read is admitted — the check is method-scoped).

**Errors: status → `code`, exactly as `FAILURES` in `src/server/routes/files.ts` maps them.**
Every failure body is `{ "error": "<reason phrase>", "code": "<one of these>" }` and nothing
else — never a path, an errno, or a filesystem's own words.

| Status | `code` | Raised by |
| :--- | :--- | :--- |
| `400` | `invalid_path` | the §2 syntactic rules; the root named for a write; a missing `?path=`; audit metadata that fails validation |
| `400` | `invalid_text` | a save body that is not valid UTF-8 (the decoder is fatal, on purpose) |
| `400` | `bad_request` | a malformed `:uuid`, a non-string `?cursor=`, a body where a body is required — the status's default code, for a refusal with no code of its own |
| `403` | `symlink_refused` | a symlink at any component of the path |
| `403` | `path_refused` | the path resolves outside the workspace, **or** the file's link count is above one (§2's hardlink rule) |
| `404` | `not_found` | an unknown project (indistinguishable from an unknown file), or no such file |
| `406` | `binary` / `too_large_for_editor` | the editor's two refusals — both are "download it instead" |
| `409` | `not_a_file`, `not_a_directory`, `exists`, `not_empty`, `unsupported_kind` | the target has the wrong shape for the operation |
| `412` | `stale_version` | `If-Match` did not equal the hash of the file on disk |
| `413` | `too_large` | over the save body limit, or past `PANEL_UPLOAD_MAX_BYTES` |
| `415` | `bad_request` | the wrong body media type — `text/plain` for a save, `application/octet-stream` for an upload |
| `428` | `precondition_required` | a write with no `If-Match` at all |
| `500` | `server_error` | the workspace root is missing, not a directory, or a symlink; and anything unrecognised, whose message is dropped |
| `507` | `io_failed` | `ENOSPC`, `EDQUOT`, `EIO`, `EROFS` — a full, over-quota or read-only volume: a fact about the disk, not a path refusal |

---

## 9. Tests, and 10. Files

Beyond the adversarial table in §2: an `ETag`/`If-Match` round trip including a file changed
underneath; an atomic save asserted by killing the write between `fsync` and `rename` (the
original is intact, the tmp file is swept); a binary file refused to the editor and served to
download; a Persian filename surviving `Content-Disposition` and coming back byte-identical;
a 300-byte Persian component refused; a directory listing that does not follow a symlinked
directory; and a sweep asserting that no route under `/api/projects/:uuid/file*` can reach
`claude-home` by any path in the table.

**10. Files.** The same list as the header of this document, by section: §2 is
`src/server/utils/contain-path.ts` (plus the table's own tests), §4–§6 are
`src/server/services/files.service.ts` with `src/client/lib/files.ts` and
`src/client/pages/files/FileBrowser.tsx` / `FileEditor.tsx`, and §8 is
`src/server/routes/files.ts`. Tests: `tests/unit/contain-path.test.ts`,
`tests/unit/files.service.test.ts`, `tests/unit/files-client.test.ts`,
`tests/integration/files.test.ts`, `tests/integration/files-adversarial.test.ts`,
`tests/integration/m23-ui.test.ts`.

---

## Residuals

Three windows this design does not close, named so nobody has to rediscover them:

- **The hardlink residual is closed**, by §2's link-count rule: a regular file with
  `st.nlink > 1` is refused for the editor read and for the download, decided on the
  `O_NOFOLLOW` descriptor's own `fstat` and before a byte of it is read — so `realpath`'s
  blindness to a second name no longer matters. Writes were never at risk: the atomic
  tmp+rename replaces a directory entry and never writes through the other name, so the
  other name keeps its bytes.
- **The intermediate-directory swap is not closed.** `resolveInProject` returns a path, not a
  handle, and a path is not held open. §2's step 4 re-resolves the existing prefix, and
  `O_NOFOLLOW` answers `ELOOP` (`403 symlink_refused`) when the *final* component becomes a
  symlink after the walk — but a **directory** component swapped for a symlink between the
  return and the `open` is followed by the kernel, because `O_NOFOLLOW` only covers the last
  component. Closing it needs an `openat`-per-component walk, which Node's `fs` does not
  expose. The window is real and is documented as such in `contain-path.ts`'s own header.
- **The overwrite race is not closed.** A save or an overwrite hashes the file, compares
  `If-Match`, and only then renames over it, so `412` proves the file was stale *when it was
  read*, not that it still is: a writer landing between the comparison and the rename is
  replaced without a second comparison. The same shape applies to `rename`, whose destination
  is checked `requireMissing` and then handed to `rename(2)`. Creation is the exception that
  is closed — it commits with `link(2)`, so a target that appears in the window loses with
  `409 exists` rather than being overwritten.
