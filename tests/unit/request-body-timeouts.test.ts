/**
 * The M2.3 P6c1 receive-timeout policy, driven by an injected timer pair — so
 * every case below is *the deadline itself*, not thirty seconds of wall clock.
 *
 * These tests are about the state machine, not the socket: arm on a declared
 * body, disarm on every exit, upgrade only through `admitChunkBody`, deliver
 * the ordinary 408 through the reply pipeline, cancel a pending read in
 * inactivity mode, and never double-fire. The wire-level proof (a real 408 on
 * a loopback socket, a >30 s progressing upload surviving) lives in
 * `tests/integration/upload-timeouts.test.ts`.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  BodyTimeoutError,
  REQUEST_TIMEOUT_MS,
  HEADER_RECEIVE_TIMEOUT_MS,
  HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
  UPLOAD_INACTIVITY_TIMEOUT_MS,
  RequestBodyTimeouts,
  type TimeoutHandle,
} from '../../src/server/utils/request-body-timeouts.js';

/** A timer pair the test drives by hand: fire one, or cancel it. */
function manualTimers(): {
  timers: { setTimeout(fn: () => void, ms: number): TimeoutHandle; clearTimeout(h: TimeoutHandle): void };
  pending: () => { ms: number; fire(): void }[];
} {
  let next = 1;
  const live = new Map<number, { ms: number; fn: () => void }>();
  return {
    timers: {
      setTimeout(fn: () => void, ms: number): TimeoutHandle {
        const id = next++;
        live.set(id, { ms, fn });
        return { id } as unknown as TimeoutHandle;
      },
      clearTimeout(h: TimeoutHandle): void {
        live.delete((h as unknown as { id: number }).id);
      },
    },
    pending: () =>
      [...live.entries()].map(([id, { ms, fn }]) => ({
        ms,
        fire: () => {
          if (!live.delete(id)) return; // already cleared: Node would not run it either
          fn();
        },
      })),
  };
}

interface FakeRaw {
  headers: Record<string, string | undefined>;
  socket: { pause?: () => void } | undefined;
  paused: boolean;
  destroyed: boolean;
  closed: boolean;
  errored: unknown;
  /** Node sets `IncomingMessage.complete` only when the parser saw the full body. */
  complete?: boolean;
  destroy(err?: unknown): void;
}

function fakeRaw(headers: Record<string, string | undefined>): FakeRaw & EventEmitter {
  const ee = new EventEmitter() as FakeRaw & EventEmitter;
  ee.headers = headers;
  ee.socket = {
    pause: () => {
      ee.paused = true;
    },
  };
  ee.paused = false;
  ee.destroyed = false;
  ee.closed = false;
  ee.errored = null;
  // A real `IncomingMessage` starts with `complete === false` and only flips
  // to true once the parser has seen the full body. Fakes default to false so a
  // test must state explicitly when the inbound body completed.
  ee.complete = false;
  // What the policy's post-flush settle does to a real `IncomingMessage`.
  ee.destroy = (err?: unknown) => {
    ee.destroyed = true;
    ee.errored = err ?? null;
  };
  return ee;
}

interface FakeReply {
  sent: boolean;
  statusCode: number | undefined;
  headers: Record<string, string>;
  body: string | undefined;
  /** The raw `ServerResponse` stand-in: an emitter for 'finish'/'close'. */
  raw: EventEmitter;
  header(name: string, value: string): FakeReply;
  code(status: number): FakeReply;
  send(payload: string): FakeReply;
}

function fakeReply(): FakeReply {
  const reply = {
    sent: false,
    statusCode: undefined as number | undefined,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    raw: new EventEmitter(),
    header(name: string, value: string): FakeReply {
      reply.headers[name.toLowerCase()] = value;
      return reply;
    },
    code(status: number): FakeReply {
      reply.statusCode = status;
      return reply;
    },
    send(payload: string): FakeReply {
      reply.sent = true;
      reply.body = payload;
      return reply;
    },
  };
  return reply as unknown as FakeReply;
}

function pair(raw: FakeRaw & EventEmitter, reply: FakeReply): { req: FastifyRequest; reply: FastifyReply } {
  return { req: { raw, headers: raw.headers } as unknown as FastifyRequest, reply: reply as unknown as FastifyReply };
}

const errorBody = (status: number): string => JSON.stringify({ error: `E${status}`, code: 'bad_request' });

function policy(timers?: { setTimeout(fn: () => void, ms: number): TimeoutHandle; clearTimeout(h: TimeoutHandle): void }): RequestBodyTimeouts {
  return new RequestBodyTimeouts({
    timeouts: {
      requestMs: HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
      headersMs: HEADER_RECEIVE_TIMEOUT_MS,
      ordinaryMs: REQUEST_TIMEOUT_MS,
      inactivityMs: UPLOAD_INACTIVITY_TIMEOUT_MS,
    },
    errorBody,
    ...(timers ? { timers } : {}),
  });
}

describe('RequestBodyTimeouts — arming', () => {
  it('the shipped constants are exactly these', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(HEADER_RECEIVE_TIMEOUT_MS).toBe(30_000);
    expect(HTTP_REQUEST_RECEIVE_TIMEOUT_MS).toBe(300_000);
    expect(UPLOAD_INACTIVITY_TIMEOUT_MS).toBe(30_000);
  });

  it('arms the ordinary budget only for a request that declares a body', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);

    const body = pair(fakeRaw({ 'content-length': '10' }), fakeReply());
    p.onRequest(body.req, body.reply, () => {});
    expect(pending()).toHaveLength(1);
    expect(pending()[0]!.ms).toBe(30_000);

    // No framing headers and no length: nothing to receive, nothing to arm.
    const bare = pair(fakeRaw({}), fakeReply());
    p.onRequest(bare.req, bare.reply, () => {});
    expect(pending()).toHaveLength(1);

    // A zero length declares no payload either.
    const zero = pair(fakeRaw({ 'content-length': '0' }), fakeReply());
    p.onRequest(zero.req, zero.reply, () => {});
    expect(pending()).toHaveLength(1);

    // An unframed body is exactly the slow-loris shape: armed.
    const chunked = pair(fakeRaw({ 'transfer-encoding': 'chunked' }), fakeReply());
    p.onRequest(chunked.req, chunked.reply, () => {});
    expect(pending()).toHaveLength(2);

    p.dispose();
    expect(pending()).toHaveLength(0);
  });

  it('delivers the ordinary 408 through the reply, marking and pausing the socket', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});

    pending()[0]!.fire();

    expect(reply.sent).toBe(true);
    expect(reply.statusCode).toBe(408);
    expect(reply.body).toBe(errorBody(408));
    expect(reply.headers['connection']).toBe('close');
    expect(raw.paused, 'the socket must stop being fed').toBe(true);
    expect(p.refusedConnections.has(raw.socket as object), 'the connection joins the shared refused set').toBe(true);
    expect(pending(), 'the fired timer is gone').toHaveLength(0);

    // The reader settles only once the 408 is off the wire: destroying before
    // the flush could cut the answer, so the raw request is still intact here,
    // destroyed on the response's 'finish', and a later 'close' is inert.
    expect(raw.destroyed, 'the 408 has not been flushed yet').toBe(false);
    reply.raw.emit('finish');
    expect(raw.destroyed, 'the flushed 408 settles any mid-read handler').toBe(true);
    reply.raw.emit('close');
    expect(reply.raw.listenerCount('finish')).toBe(0);
    expect(reply.raw.listenerCount('close')).toBe(0);

    // The other write exit: the socket dies before the flush, and the reader is
    // settled on that instead — a handler must never wait past either exit.
    const early = pair(fakeRaw({ 'content-length': '10' }), fakeReply());
    p.onRequest(early.req, early.reply, () => {});
    pending()[0]!.fire();
    expect((early.req.raw as unknown as FakeRaw).destroyed).toBe(false);
    (early.reply as unknown as FakeReply).raw.emit('close');
    expect((early.req.raw as unknown as FakeRaw).destroyed).toBe(true);
  });

  it('a fired ordinary deadline cannot fire twice, and disarms on body end', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);

    const fired = pair(fakeRaw({ 'content-length': '10' }), fakeReply());
    p.onRequest(fired.req, fired.reply, () => {});
    pending()[0]!.fire();
    expect(pending()).toHaveLength(0);

    const ended = pair(fakeRaw({ 'content-length': '10' }), fakeReply());
    p.onRequest(ended.req, ended.reply, () => {});
    expect(pending()).toHaveLength(1);
    (ended.req.raw as unknown as EventEmitter).emit('end');
    expect(pending(), "a completed body's deadline is gone").toHaveLength(0);
    // The response exit is idempotent on top of that.
    p.onResponse(ended.req, ended.reply, () => {});
    expect(pending()).toHaveLength(0);

    p.dispose();
  });

  it('the response exit clears the deadline once the inbound body completed', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    // A fully received body: Node's parser set `complete`, and there is nothing
    // left to receive, so the slow handler/hash/fsync is never cut.
    const raw = fakeRaw({ 'content-length': '10' });
    raw.complete = true;
    const reply = fakeReply();
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    expect(pending()).toHaveLength(1);
    p.onResponse(req, reply as unknown as FastifyReply, () => {});
    expect(pending(), 'a completed body has no receive deadline left').toHaveLength(0);
    p.dispose();
  });

  it('the response exit RETAINS the deadline when the inbound body is incomplete', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    // An early rejection (401/403/404/429/413): the reply was sent, but the
    // request body was never fully received (`complete` is still false, no
    // 'end'). A finished response is NOT evidence the body arrived, so the
    // ordinary budget must keep running — this is the P6c1f gap.
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    reply.sent = true;
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    expect(pending()).toHaveLength(1);
    p.onResponse(req, reply as unknown as FastifyReply, () => {});
    expect(pending(), 'an incomplete body keeps its budget after the response').toHaveLength(1);
    p.dispose();
  });

  it('a deadline that fires after the response finished refuses and closes without a second answer', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    reply.sent = true; // the early response is off the wire
    // The raw response already flushed: attach-then-check must settle now.
    (reply.raw as unknown as { writableFinished: boolean }).writableFinished = true;
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    p.onResponse(req, reply as unknown as FastifyReply, () => {}); // body incomplete: retained

    pending()[0]!.fire();

    // No second response was written; the already-issued one stands alone.
    expect(reply.statusCode, 'no second status is set').toBeUndefined();
    expect(reply.body, 'no second body is sent').toBeUndefined();
    // The connection joins the shared refused set and stops being fed.
    expect(p.refusedConnections.has(raw.socket as object)).toBe(true);
    expect(raw.paused).toBe(true);
    // The flushed response means the request is destroyed right away, which
    // settles any reader and bounds the socket — far before the native 300s.
    expect(raw.destroyed).toBe(true);
    expect(pending(), 'the fired timer is gone').toHaveLength(0);
    p.dispose();
  });

  it('a deadline after an unflushed already-sent response waits for the flush before settling', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    reply.sent = true; // sent but not yet flushed
    (reply.raw as unknown as { writableFinished: boolean }).writableFinished = false;
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    p.onResponse(req, reply as unknown as FastifyReply, () => {});

    pending()[0]!.fire();
    // The response is still being handed to the socket: tearing down now could
    // cut the answer, so the reader is settled only once it flushes.
    expect(raw.destroyed, 'the already-issued response has not flushed yet').toBe(false);
    expect(p.refusedConnections.has(raw.socket as object)).toBe(true);
    reply.raw.emit('finish');
    expect(raw.destroyed, 'the flushed response settles the reader and closes').toBe(true);
    expect(reply.raw.listenerCount('finish')).toBe(0);
    expect(reply.raw.listenerCount('close')).toBe(0);
    p.dispose();
  });
});

describe('RequestBodyTimeouts — the admitted chunk upgrade', () => {
  it('swaps the ordinary budget for payload inactivity, and only positively', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    expect(pending()[0]!.ms).toBe(30_000);

    const watch = p.admitChunkBody(req);
    expect(watch).not.toBeNull();
    expect(pending(), 'exactly one timer, the inactivity one').toHaveLength(1);
    expect(pending()[0]!.ms).toBe(30_000);

    // Empty frames and zero-length pieces never reset the clock.
    watch!.progress(0);
    expect(pending(), 'a zero-byte piece does not reset').toHaveLength(1);
    watch!.progress(64);
    expect(pending(), 'one reset, one timer').toHaveLength(1);
    expect(pending()[0]!.ms).toBe(30_000);

    watch!.settled();
    expect(pending(), 'a settled read has no timer left').toHaveLength(0);
    p.dispose();
  });

  it('cancels a pending read with BodyTimeoutError when the deadline fires', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    const watch = p.admitChunkBody(req);

    let cancelled: unknown = null;
    watch!.attach((err) => {
      cancelled = err;
    });
    pending()[0]!.fire();

    expect(cancelled).toBeInstanceOf(BodyTimeoutError);
    expect(reply.sent, 'the handler owns the reply — the policy never double-sends').toBe(false);
    expect(pending()).toHaveLength(0);

    // A reader attaching *after* the fire settles at once: it never waits forever.
    let late: unknown = null;
    watch!.attach((err) => {
      late = err;
    });
    expect(late).toBeInstanceOf(BodyTimeoutError);
    p.dispose();
  });

  it('admit on a request that already fired returns a watch that cancels immediately', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    pending()[0]!.fire(); // the ordinary 408 is already on its way
    const watch = p.admitChunkBody(req);
    expect(watch).not.toBeNull();
    let cancelled: unknown = null;
    watch!.attach((err) => {
      cancelled = err;
    });
    expect(cancelled).toBeInstanceOf(BodyTimeoutError);
    p.dispose();
  });

  it('admit on a request that declared no body has nothing to upgrade', () => {
    const p = policy();
    const { req, reply } = pair(fakeRaw({}), fakeReply());
    p.onRequest(req, reply, () => {});
    expect(p.admitChunkBody(req)).toBeNull();
    p.dispose();
  });

  it('progress after settle is inert, and dispose clears an armed inactivity timer', () => {
    const { timers, pending } = manualTimers();
    const p = policy(timers);
    const raw = fakeRaw({ 'content-length': '10' });
    const reply = fakeReply();
    const { req } = pair(raw, reply);
    p.onRequest(req, reply as unknown as FastifyReply, () => {});
    const watch = p.admitChunkBody(req);
    watch!.settled();
    watch!.progress(1024); // must not resurrect a timer
    expect(pending()).toHaveLength(0);

    // And an armed one is cleared by dispose (the server's onClose path).
    const raw2 = fakeRaw({ 'content-length': '10' });
    const reply2 = fakeReply();
    const { req: req2 } = pair(raw2, reply2);
    p.onRequest(req2, reply2 as unknown as FastifyReply, () => {});
    p.admitChunkBody(req2);
    expect(pending()).toHaveLength(1);
    p.dispose();
    expect(pending()).toHaveLength(0);
  });
});
