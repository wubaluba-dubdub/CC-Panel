import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * The M2.3 P6c1 receive-timeout policy: one module owning every per-request body
 * timer the panel arms, its cleanup, and the route-scoped upgrade seam.
 *
 * ── Why a module and not a Node socket timeout ────────────────────────────────
 *
 * Node's `server.requestTimeout` bounds receiving the ENTIRE request and is a
 * server-wide number: there is no supported per-route override, and mutating it
 * while one upload runs would hand every concurrent request that job's policy.
 * So the native ceiling is set once, generously (300 s — a progressing upload
 * may legitimately take longer than any body budget below), and the *ordinary*
 * 30-second receive budget lives here as a per-request timer instead:
 * an application-level deadline that starts when the headers are accepted,
 * ends when the body is fully received, and answers 408 itself while the
 * client is still connected.
 *
 * The admitted chunk route replaces that deadline with a payload-INACTIVITY
 * policy: {@link RequestBodyTimeouts.admitChunkBody} is called by the handler
 * only after auth/CSRF/full-session/owned-job admission has succeeded, and from
 * then on only *positive payload bytes* on THIS request's body reset the clock.
 * Bytes on another connection, another request, empty frames, headers or
 * trailers cannot, because the timer is captured per request in a WeakMap keyed
 * on this request's raw stream and reset only through this request's watch.
 *
 * ── Ownership of every timer ──────────────────────────────────────────────────
 *
 * One `RequestBodyTimeouts` instance per built server. Each request that
 * declares a body gets exactly one armed timer at a time (mode `ordinary`, then
 * optionally `inactivity`), stored in a WeakMap keyed by `req.raw` and tracked
 * in a bounded live set. Every exit disarms: body `'end'` (payload complete),
 * request `'close'`/`'error'` (abort), the `onResponse` hook (reply sent), the
 * route's `settled()` seam (reader finished), `app.close()` ({@link dispose}),
 * and the timeout action itself. Disarm is idempotent, so racing exits cannot
 * double-fire. Timers use libuv's monotonic scheduler — no wall-clock reading
 * exists in this file — and are `unref`d so a pending deadline never holds the
 * event loop open.
 *
 * ── What the timeout does, in each mode ───────────────────────────────────────
 *
 * - **ordinary**: the receive budget expired. If no handler is running (a
 *   stalled buffered body), this instance delivers the 408 itself through the
 *   normal `reply.send` pipeline (so the security-header `onSend` hooks run),
 *   after marking the socket in the shared refused-connection set and pausing
 *   it — the same shared policy `routes/uploads.ts` uses for a refused body, so
 *   a pipelined mutation on the connection can never execute. The legacy
 *   streaming `PUT /files` may still be mid-read when this fires; the first
 *   send wins there, and once that 408 has been fully handed to the socket
 *   (`'finish'` on the raw response) this instance destroys the request stream,
 *   which settles that reader from its own terminal state — so the handler's
 *   `finally` removes its temp file exactly as the old native 30 s
 *   `requestTimeout` cut did, while the 408 itself is delivered in full. The
 *   destroy waits for `'finish'` deliberately: the pause stops the socket from
 *   ever observing the client's FIN, so nothing else would settle the reader,
 *   and tearing down before the flush could cut the answer being written.
 * - **inactivity**: a handler IS running and reading; the registered cancel
 *   callbacks settle that read with a {@link BodyTimeoutError} so the normal
 *   error pipeline produces the 408 and, crucially, the service's `finally`
 *   releases the per-upload single-flight lock. This instance never writes a
 *   reply in this mode (the handler owns it); if a handler exits without ever
 *   reading, `onResponse` still disarms.
 *
 * Test seams here are narrow and default-off: an injected timer pair for the
 * unit tests. Integration tests inject short *values* through `ServerConfig`
 * instead — production never reads an environment variable to bypass anything.
 */

/** The ordinary request-body receive budget (was the old native requestTimeout). */
export const REQUEST_TIMEOUT_MS = 30_000;

/** The native header-receive guard, set explicitly on the Node server. */
export const HEADER_RECEIVE_TIMEOUT_MS = 30_000;

/** The native entire-request guard (Node `server.requestTimeout`), nonzero. */
export const HTTP_REQUEST_RECEIVE_TIMEOUT_MS = 300_000;

/** Payload-idle budget for an admitted upload chunk, reset by every payload byte. */
export const UPLOAD_INACTIVITY_TIMEOUT_MS = 30_000;

/**
 * The four receive-timeout numbers, resolved once per built server.
 *
 * `app.ts` decorates every server with its resolved pair so a test can read
 * *what actually applied* off the running instance rather than off the
 * constant it hopes was used — which is how the default-policy trace asserts
 * the shipped numbers are the shipped numbers.
 */
export interface ResolvedBodyTimeouts {
  /** Native `server.requestTimeout`. */
  readonly requestMs: number;
  /** Native `server.headersTimeout`. */
  readonly headersMs: number;
  /** Ordinary body budget — the per-request timer in ordinary mode. */
  readonly ordinaryMs: number;
  /** Admitted-chunk payload-idle budget — the per-request timer once admitted. */
  readonly inactivityMs: number;
}

/**
 * Raised — into the pending body read — when a receive deadline expires.
 *
 * It carries no wire code of its own: `UploadsService.asUploadError` maps it to
 * the service vocabulary (`timeout`) and `routes/uploads.ts` maps that onto the
 * existing closed set as `408` + `bad_request`. Nothing here ever adds a code
 * to `ErrorCode`.
 */
export class BodyTimeoutError extends Error {
  constructor(message = 'request body receive timed out') {
    super(message);
    this.name = 'BodyTimeoutError';
  }
}

/**
 * The payload-progress/cancel seam handed to `UploadsService.appendChunk` for
 * one admitted chunk request, and owned by the request's timer state.
 *
 * - `progress(bytes)` — called only for a piece with `bytes > 0`; that is the
 *   only thing that resets the inactivity clock.
 * - `settled()` — the payload finished (or the read failed): stop monitoring.
 * - `attach(cancel)` — registers the reader's abort callback and returns its
 *   unsubscribe. If the deadline already fired, `cancel` runs immediately, so
 *   a reader attaching after the fact can never wait forever. The callback
 *   receives the error to reject with.
 */
export interface ChunkBodyWatch {
  progress(bytes: number): void;
  settled(): void;
  attach(cancel: (err: unknown) => void): () => void;
}

/** A timer pair. TEST SEAM: production passes none and gets Node's own timers. */
export interface TimeoutTimers {
  setTimeout(fn: () => void, ms: number): TimeoutHandle;
  clearTimeout(handle: TimeoutHandle): void;
}

/** What a timer handle must offer — only `unref`, which Node's provides. */
export interface TimeoutHandle {
  unref?(): void;
}

export interface RequestBodyTimeoutsOptions {
  /** The per-server resolved numbers; this class reads the two budgets. */
  readonly timeouts: ResolvedBodyTimeouts;
  /** The exact generic error body, supplied by `app.ts` so 408 shares one shape. */
  readonly errorBody: (status: number) => string;
  /** TEST SEAM: an injected timer pair for deterministic unit tests. Production: none. */
  readonly timers?: TimeoutTimers | undefined;
}

type Mode = 'ordinary' | 'inactivity' | 'done';

interface RequestState {
  mode: Mode;
  /** True once a deadline actually fired (as opposed to being disarmed cleanly). */
  timedOut: boolean;
  timer: TimeoutHandle | null;
  /** Reader cancel callbacks; populated only while mode === 'inactivity'. */
  readonly cancels: Set<(err: unknown) => void>;
  /** Removes the raw-stream listeners this state installed. */
  detachRaw: () => void;
  /** The reply captured at arm time — how the ordinary mode answers 408. */
  reply: FastifyReply;
  req: FastifyRequest;
}

const nodeTimers: TimeoutTimers = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms) as TimeoutHandle;
    handle.unref?.();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** Stop feeding the parser: an injected request's fake socket may have no pause. */
function pauseSocket(req: FastifyRequest): void {
  const socket = req.raw.socket as { pause?: () => void } | undefined;
  socket?.pause?.();
}

/**
 * Does this request declare a body worth a receive deadline?
 *
 * A `Content-Length` of 0 and the absence of both framing headers mean the
 * message has no body at all — arming a deadline for those would punish a slow
 * *handler* for a request that had nothing to receive. `Transfer-Encoding`
 * declares an unbounded-length body however much or how little arrives, which
 * is exactly the slow-loris shape the ordinary budget exists to cut. An
 * irregular `Content-Length` was already refused by Node's framing parser
 * before Fastify hooks ran, so this is a judgement on what Node accepted.
 */
function declaresBody(req: FastifyRequest): boolean {
  const te = req.headers['transfer-encoding'];
  if (te !== undefined && String(te).length > 0) return true;
  const cl = req.headers['content-length'];
  if (typeof cl !== 'string' || !/^\d+$/.test(cl)) return false;
  return Number(cl.replace(/^0+(?=\d)/, '')) > 0;
}

/**
 * One per-server policy instance. See the module comment for the ownership and
 * delivery rules; instances are built in `app.ts` and live exactly as long as
 * the server (an `onClose` hook calls {@link dispose}).
 */
export class RequestBodyTimeouts {
  readonly #ordinaryMs: number;
  readonly #inactivityMs: number;
  readonly #errorBody: (status: number) => string;
  readonly #timers: TimeoutTimers;
  /** The shared refused-connection set `routes/api.ts` also hijacks on. */
  readonly refusedConnections = new WeakSet<object>();
  /** Live per-request states — bounded by in-flight requests; iterated only on close. */
  readonly #live = new Set<RequestState>();

  constructor(opts: RequestBodyTimeoutsOptions) {
    this.#ordinaryMs = opts.timeouts.ordinaryMs;
    this.#inactivityMs = opts.timeouts.inactivityMs;
    this.#errorBody = opts.errorBody;
    this.#timers = opts.timers ?? nodeTimers;
  }

  /** Clear every armed timer. Called from the server's `onClose` hook. */
  dispose(): void {
    for (const state of [...this.#live]) this.#disarm(state);
    this.#live.clear();
  }

  // ── Lifecycle hooks (registered at the root scope in `app.ts`) ──────────────

  /**
   * After the headers are accepted: arm the ordinary body deadline when — and
   * only when — the request actually declares a body. Never blocks the chain.
   */
  onRequest = (req: FastifyRequest, reply: FastifyReply, done: () => void): void => {
    if (declaresBody(req)) this.#arm(req, reply, this.#ordinaryMs, 'ordinary');
    done();
  };

  /**
   * The response exit. A finished response is NOT evidence the inbound body
   * arrived, so this only disarms when Node's parser says the body fully
   * completed (`req.raw.complete`). An early 401/403/404/429/413 answered while
   * the client was still mid-body leaves the ordinary budget running, so the
   * unread bytes are still bounded and the socket is closed right after the
   * flush — this is the P6c1f gap. A completed body disarms here as a backstop
   * for paths where `'end'` is late by construction, so a slow handler, hash,
   * fsync or login padding is never cut.
   */
  onResponse = (req: FastifyRequest, _reply: FastifyReply, done: () => void): void => {
    const state = this.#states.get(req.raw);
    if (state !== undefined && (req.raw as { complete?: boolean }).complete === true) {
      this.#disarm(state);
    }
    done();
  };

  // ── The route-scoped upgrade ────────────────────────────────────────────────

  /**
   * Called by the exact chunk handler, after admission, before the body is
   * read: it swaps the ordinary receive budget for payload inactivity and
   * returns the watch `appendChunk` threads into the bounded reader.
   *
   * Returns `null` only when there is no live state to upgrade — a body that
   * declared nothing (nothing to monitor) or a request whose deadline already
   * fired before the handler started (the ordinary 408 is already on its way;
   * there is nothing left to protect). No other route calls this, so no path
   * substring, header, query or unknown job can obtain the exemption: an
   * unauthenticated, CSRF-rejected or foreign-job request never reaches the
   * handler and keeps the ordinary budget it started with.
   */
  admitChunkBody(req: FastifyRequest): ChunkBodyWatch | null {
    const state = this.#states.get(req.raw);
    if (state === undefined) return null;
    if (state.mode === 'done') {
      // Fired before the handler ran: attach() below cancels immediately, so a
      // reader that still starts settles at once instead of waiting forever.
      return this.#watch(state);
    }
    if (state.mode === 'ordinary') {
      this.#clearTimer(state);
      state.mode = 'inactivity';
      this.#armTimer(state, this.#inactivityMs);
    }
    return this.#watch(state);
  }

  // ── The state machine ───────────────────────────────────────────────────────

  readonly #states = new WeakMap<object, RequestState>();

  #arm(req: FastifyRequest, reply: FastifyReply, ms: number, mode: Mode): void {
    const state: RequestState = {
      mode,
      timedOut: false,
      timer: null,
      cancels: new Set(),
      detachRaw: () => {},
      reply,
      req,
    };
    const raw = req.raw;
    const onEnd = (): void => this.#disarm(state);
    const onClose = (): void => this.#disarm(state);
    const onError = (): void => this.#disarm(state);
    raw.on('end', onEnd);
    raw.on('close', onClose);
    raw.on('error', onError);
    state.detachRaw = () => {
      raw.off('end', onEnd);
      raw.off('close', onClose);
      raw.off('error', onError);
    };
    this.#states.set(raw, state);
    this.#live.add(state);
    this.#armTimer(state, ms);
  }

  #armTimer(state: RequestState, ms: number): void {
    this.#clearTimer(state);
    state.timer = this.#timers.setTimeout(() => {
      this.#onFire(state);
    }, ms);
  }

  #clearTimer(state: RequestState): void {
    if (state.timer !== null) {
      this.#timers.clearTimeout(state.timer);
      state.timer = null;
    }
  }

  /** Idempotent: every exit path calls this, in any order, more than once. */
  #disarm(state: RequestState): void {
    if (state.mode === 'done' && state.timer === null && state.cancels.size === 0) return;
    this.#clearTimer(state);
    state.mode = 'done';
    state.cancels.clear();
    state.detachRaw();
    this.#live.delete(state);
    this.#states.delete(state.req.raw);
  }

  #onFire(state: RequestState): void {
    if (state.mode === 'done') return;
    state.timedOut = true;
    const mode = state.mode;
    this.#clearTimer(state);
    state.mode = 'done';
    state.detachRaw();
    this.#live.delete(state);
    // The `#states` entry deliberately survives the fire: a handler that starts
    // *after* the ordinary deadline was delivered (a slow admission chain) still
    // finds its request here, and `admitChunkBody` returns a watch whose
    // `attach` cancels at once instead of a reader waiting on a socket this
    // policy already paused. It is a WeakMap — the entry leaves with the
    // request — and `#disarm`'s idempotence means a later `onResponse` cannot
    // touch anything the fire already settled.

    const { reply, req } = state;

    // The reply was already sent (an early 401/403/404/429/413 answered before
    // the inbound body completed, or a hijack). There is no second answer to
    // give and — in inactivity mode — no reader left to cancel that could still
    // produce one, so both shapes settle the same way: join the shared
    // refused-connection policy, pause the parser so unread bytes can never
    // become a pipelined follow-up, and bound the socket by destroying the raw
    // request once the already-issued response has flushed. No second 408 is
    // written and no response body is drained.
    if (reply.sent) {
      state.cancels.clear();
      this.#markRefused(req);
      this.#refuseAndCloseAfterFlush(req, reply);
      return;
    }

    if (mode === 'inactivity') {
      // The handler owns the reply: settle its pending body read with the
      // timeout error so the normal pipeline produces the 408, the refused
      // connection marking runs, and the service's `finally` releases the
      // per-upload lock. Cancels registered later (a reader attaching after
      // the fact) are invoked immediately by `attach`.
      const err = new BodyTimeoutError();
      const cancels = [...state.cancels];
      state.cancels.clear();
      for (const cancel of cancels) {
        try {
          cancel(err);
        } catch {
          /* a reader that threw while settling must not strand the others */
        }
      }
      return;
    }

    // Ordinary mode: the budget for receiving this body has passed. Two shapes
    // land here, answered identically:
    //
    // - No handler is running for the stalled body — buffered parsers hand the
    //   stream over unread, and the chunk route upgrades to inactivity before
    //   its first await — so this instance delivers the 408 itself through the
    //   normal reply pipeline, so `onSend` security headers apply.
    // - The legacy `PUT /files` handler *is* mid-read: it streams like the
    //   chunk route but has no upgrade, and a slow legacy upload was always cut
    //   at 30 s by the old native `requestTimeout`. The first send still wins —
    //   Fastify no-ops the handler's later attempt — and once this 408 has
    //   been flushed, the raw request is destroyed: the pause above means the
    //   socket would never observe the client's FIN, so the mid-read `for await`
    //   in `files.upload` would otherwise wait forever with its temp file open.
    //   Destroying the *request* (not just the socket — a destroyed socket does
    //   not reach its `IncomingMessage`) rejects that reader from its own
    //   terminal state, the `finally` unlinks the `.tmp`, and no `'error'`
    //   event is raised, so a request with no consumer at all cannot throw one.
    //
    // The connection is refused first: unread bytes must never be parsed as a
    // pipelined follow-up request.
    state.cancels.clear();
    this.#markRefused(req);
    // Attached before the send so the flush cannot be missed: the first write
    // exit — `'finish'` (delivered) or `'close'` (the socket went first) —
    // settles any reader of this request. `destroy()` is idempotent, so both
    // exits firing costs nothing.
    const raw = req.raw;
    const settleReader = (): void => {
      reply.raw.off('finish', settleReader);
      reply.raw.off('close', settleReader);
      raw.destroy();
    };
    reply.raw.once('finish', settleReader);
    reply.raw.once('close', settleReader);
    reply.header('Connection', 'close');
    reply.code(408).header('Content-Type', 'application/json').send(this.#errorBody(408));
  }

  /** Mark the connection refused and stop feeding the parser. Never throws. */
  #markRefused(req: FastifyRequest): void {
    const socket = req.raw.socket;
    // An injected request's fake socket may not exist; the marking is for real
    // connections, and a refusal must never throw on its way out.
    if (typeof socket === 'object' && socket !== null) {
      this.refusedConnections.add(socket);
    }
    pauseSocket(req);
  }

  /**
   * The reply already went out; the only thing left is to bound the socket.
   *
   * `reply.sent` is true once the response was hijacked OR `raw.writableEnded`,
   * so the response may still be mid-flush. Attaching `'finish'`/`'close'`
   * *before* checking means a flush that already happened is not missed: if the
   * response is already finished or destroyed, settle immediately rather than
   * waiting on an event that will never re-fire. Both write exits — and a
   * double-fire — settle idempotently by destroying the raw request, which
   * rejects any pending reader from its own terminal state and lets the socket
   * close, all without writing a second response.
   */
  #refuseAndCloseAfterFlush(req: FastifyRequest, reply: FastifyReply): void {
    const raw = req.raw;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      reply.raw.off('finish', settle);
      reply.raw.off('close', settle);
      raw.destroy();
    };
    reply.raw.once('finish', settle);
    reply.raw.once('close', settle);
    // Attach-then-check: already flushed (or the socket already went) → settle
    // now instead of waiting for an event that already fired.
    if (reply.raw.writableFinished === true || reply.raw.destroyed === true) {
      settle();
    }
  }

  #watch(state: RequestState): ChunkBodyWatch {
    return {
      progress: (bytes: number): void => {
        if (bytes <= 0) return; // empty frames and zero-length pieces never reset
        if (state.mode !== 'inactivity') return;
        this.#armTimer(state, this.#inactivityMs);
      },
      settled: (): void => {
        // Payload complete (or the read failed): stop monitoring at once so
        // hashing, fsync and journal work after the body are never cut.
        this.#disarm(state);
      },
      attach: (cancel: (err: unknown) => void): (() => void) => {
        if (state.timedOut) {
          cancel(new BodyTimeoutError());
          return () => {};
        }
        if (state.mode === 'done') return () => {};
        state.cancels.add(cancel);
        return () => state.cancels.delete(cancel);
      },
    };
  }
}
