import { z } from 'zod';
import { MIN_PASSWORD_LENGTH } from './weak-passwords.js';
import { HttpError } from '../plugins/auth.js';

/**
 * Request body schemas.
 *
 * Bounded on purpose: an upper length on every field keeps a megabyte of
 * "password" out of argon2, which would otherwise be a cheap way to make the
 * server do expensive work. The global `bodyLimit` is the outer bound; these are
 * the inner ones.
 */

export const usernameSchema = z.string().min(1).max(128);

/**
 * No `.min(MIN_PASSWORD_LENGTH)` on the *login* password: rejecting a short
 * password at the schema means a short guess returns instantly, without the
 * argon2 verification, which is a length oracle and also skips the delay. Login
 * accepts any non-empty password and lets it fail the hash comparison like any
 * other wrong one.
 */
export const loginPasswordSchema = z.string().min(1).max(1024);

/** For *setting* a password, where the policy does apply. */
export const newPasswordSchema = z.string().min(MIN_PASSWORD_LENGTH).max(1024);

/**
 * The second-factor field. Either a six-digit TOTP code or a recovery code, so it
 * cannot be pinned to six digits here.
 */
export const authCodeSchema = z.string().min(1).max(64);

export const loginBody = z.object({
  username: usernameSchema,
  password: loginPasswordSchema,
});

export const codeBody = z.object({
  code: authCodeSchema,
});

export const stepUpBody = z.object({
  password: loginPasswordSchema,
  code: authCodeSchema,
});

export const changePasswordBody = z.object({
  newPassword: newPasswordSchema,
});

export const secretRefBody = z.object({
  scope: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
});

export const secretSetBody = secretRefBody.extend({
  value: z.string().min(1).max(8192),
});

export const sessionIdParams = z.object({
  id: z.coerce.number().int().positive(),
});

export const queueIdParams = z.object({
  id: z.coerce.number().int().positive(),
});

/**
 * The audit query string.
 *
 * `limit` is capped here as well as in the service: the query is authenticated, but
 * "authenticated" is not "allowed to ask for a million rows in one response".
 * `event` accepts either one value or several (`?event=a&event=b`, which Fastify
 * hands over as an array), and the ISO bounds are validated as datetimes so a
 * malformed `from` is a 400 rather than a silently empty page.
 */
export const auditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.coerce.number().int().positive().optional(),
  event: z
    .union([z.string().min(1).max(64), z.array(z.string().min(1).max(64)).max(32)])
    .optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

/**
 * The one setting the client may write.
 *
 * A closed enum rather than a string, because it is written straight into a `CHECK`
 * constrained column and because there are exactly two dictionaries. An unknown locale is a
 * 400 rather than a stored value nothing can render.
 */
export const localeBody = z.object({
  locale: z.enum(['en', 'fa']),
});

/**
 * The export-list query string.
 *
 * `limit` is capped here as well as in the service: an authenticated caller is
 * still not allowed to ask for a million rows in one response. `cursor` is the
 * opaque, versioned position marker the previous page's last row returned — a
 * bounded base64url token, length-only on the wire. The service's reader caps
 * the encoded form and each component, and refuses every malformed token with
 * the same sanitized 400, which is what keeps it from being an oracle that
 * told a probe which shapes were accepted.
 */
export const exportQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).max(256).optional(),
});

/**
 * The `POST /api/projects` body.
 *
 * Length and type only. The slug's *grammar* is `normalizeSlug`'s job and runs in the
 * route, because a refusal audit row must carry a canonical slug — so an over-long slug
 * and a syntactically impossible one take two different validators and produce the same
 * byte-identical 400, which is what stops either being a probe for what the other
 * accepts.
 */
export const projectCreateBody = z.object({
  slug: z.string().min(1).max(128),
  isolatedSettings: z.boolean().optional(),
});

/**
 * The `PATCH /api/projects/:uuid` body: the two mutable columns and nothing else.
 *
 * At least one is required — a PATCH with no fields is a 400 rather than a no-op 200,
 * so a client bug that sends an empty body is visible instead of looking like success.
 */
export const projectPatchBody = z
  .object({
    slug: z.string().min(1).max(128).optional(),
    isolatedSettings: z.boolean().optional(),
  })
  .refine((body) => body.slug !== undefined || body.isolatedSettings !== undefined, {
    message: 'at least one field is required',
  });

/**
 * The `POST /api/projects/:uuid/files/mkdir` body, and `POST …/files/rename`'s.
 *
 * ── Strings only, no extra keys, and no length limit of their own ────────────
 *
 * `.strict()` because both are *shape* declarations: an unrecognised key is a client
 * bug, and a client bug that arrives as a `201 Created` with half a body applied is one
 * somebody spends an afternoon chasing.
 *
 * No `.max()` on the strings. Two things already bound them — the global 64 KiB
 * `bodyLimit` above the parser, and `contain-path`'s own grammar, which is the one place
 * "how long may a path be" is decided — and a third limit here would be a second answer:
 * an over-long path is an *invalid path* and not a malformed body, and capping characters
 * here would make which of the two it is depend on how the bytes were spelled.
 */
export const fileMkdirBody = z
  .object({
    path: z.string(),
  })
  .strict();

export const fileRenameBody = z
  .object({
    from: z.string(),
    to: z.string(),
  })
  .strict();

/**
 * The `POST /api/projects/:uuid/uploads` body — the chunked protocol's preflight.
 *
 * ── Why `requestId` is a pattern and not "a string" ─────────────────────────
 *
 * It is the create idempotency key, generated per browser `File` job and sent
 * back on a retry. It is **not** a path, a name or anything else that will ever
 * be joined into a filename or a query, and the schema says so structurally:
 * `[\w-]` cannot contain a separator, a dot, a NUL or a space, and the length
 * bound keeps it out of the "unbounded opaque blob" class. Bounded and canonical
 * means a retry either matches a stored key exactly or is a new key — it can
 * never half-match, and it can never smuggle a traversal into a table that is
 * indexed by it.
 *
 * ── Why the object is `.strict()` ───────────────────────────────────────────
 *
 * Same reason as `fileMkdirBody`: this is a shape declaration. `overwrite` in
 * particular must be a *rejected key*, not a silently ignored one — the new
 * protocol is creation-only, and a client that thinks it asked for an overwrite
 * and got a 201 anyway is the exact bug `.strict()` exists to prevent.
 *
 * `bytes` is bounded above by `Number.MAX_SAFE_INTEGER` here and against
 * `PANEL_UPLOAD_MAX_BYTES` in the route: the schema answers "is this a number at
 * all", the route answers "is this number within the panel's cap" — which needs
 * a value only the route has, and must answer 413 rather than 400.
 */
export const uploadCreateBody = z
  .object({
    path: z.string(),
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  })
  .strict();

/** `?offset=`, judged as digits — never `Number()`'d before it is known to be one. */
export const uploadOffsetQuery = z.object({
  offset: z.string().regex(/^\d+$/),
});

/**
 * Parses a request body, turning a schema failure into a 400 with the standard
 * reason phrase and nothing else.
 *
 * Zod's own message names the failing field and its constraint. On an
 * authentication endpoint that is a free hint about what the server expects, and
 * the app's error handler already collapses every body to the status's reason
 * phrase — this keeps the detail out of the log line too.
 */
export function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw new HttpError(400, 'invalid request body');
  return result.data as z.infer<T>;
}
