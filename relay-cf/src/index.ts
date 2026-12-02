/**
 * Margin relay on Cloudflare Workers + Durable Objects (free plan, no cold
 * sleep, runs near each user). Same wire contract as relay/server.py, so
 * the app needs only a different URL + token. One Durable Object per
 * collab room and one per card-sharing mailbox; each holds its own SQLite.
 * Payloads stay opaque ciphertext: stored, forwarded, never decoded.
 *
 * Differences from server.py: room `seq` is per-room (the contract only
 * promises "everything after N"); guest passes are off (404, the dormant
 * default); the opt-in version gate is left out.
 */
import { DurableObject } from 'cloudflare:workers';

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  MAILBOX: DurableObjectNamespace<Mailbox>;
  RELAY_TOKEN: string;
  RELAY_PLUGIN_ALLOWLIST?: string;
}

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 30 * 1024 * 1024;
const TTL_MS = 3 * 3600_000;
const MAX_PER_POLL = 100;
const HEARTBEAT_MS = 25_000;
const STREAM_BACKLOG_MAX = 100;
const MAX_UPDATE_BYTES = 5 * 1024 * 1024;
const ROOM_CAP_BYTES = 200 * 1024 * 1024;
const MAX_UPDATES_PER_PAGE = 200;
const MAX_STREAMS_PER_ROOM = 10;
const STREAM_SILENT_MS = 45_000; // 3 missed presence keepalives (client sends one every 15 s)
const ROOM_IDLE_MS = 7 * 86400_000;
const PART = 1_000_000; // DO SQLite caps a value at 2 MB, so big blobs are split
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const enc = new TextEncoder();

const json = (o: unknown, status = 200): Response =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const fail = (status: number, detail: string): Response => json({ detail }, status);

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64url = (s: string): string => btoa(String.fromCharCode(...enc.encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function unb64url(s: string): string | null {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

function tokenOk(header: string | null, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const a = enc.encode(header.slice(7));
  const b = enc.encode(expected);
  // timingSafeEqual needs equal lengths; compare b to itself so a length miss costs the same
  return a.byteLength === b.byteLength ? crypto.subtle.timingSafeEqual(a, b) : !crypto.subtle.timingSafeEqual(b, b);
}

function withCors(res: Response, req: Request): Response {
  const out = new Response(res.body, res);
  out.headers.set('Access-Control-Allow-Origin', '*');
  out.headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  // "*" does not cover Authorization, so echo what the preflight asked for
  out.headers.set('Access-Control-Allow-Headers', req.headers.get('Access-Control-Request-Headers') ?? '*');
  out.headers.set('Access-Control-Max-Age', '86400');
  return out;
}

/** Live SSE fan-out held in a Durable Object's memory. */
class Streams {
  private writers = new Map<WritableStreamDefaultWriter<Uint8Array>, string | null>();
  private hb: ReturnType<typeof setInterval> | null = null;
  private seen = new Map<string, number>(); // sid → last time its client was heard from

  get size(): number {
    return this.writers.size;
  }

  open(hello: string, sid: string | null, signal?: AbortSignal): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const w = writable.getWriter();
    this.writers.set(w, sid);
    if (sid) this.seen.set(sid, Date.now());
    // client disconnect: free the slot (the runtime can report this late, hence pruneSilent too)
    w.closed.catch(() => {}).finally(() => this.drop(w));
    signal?.addEventListener('abort', () => this.drop(w));
    this.write(w, hello);
    this.hb ??= setInterval(() => {
      for (const w of this.writers.keys()) this.write(w, ': hb\n\n');
      if (this.writers.size === 0 && this.hb) {
        clearInterval(this.hb);
        this.hb = null;
      }
    }, HEARTBEAT_MS);
    return new Response(readable, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' },
    });
  }

  send(frame: object, skipSid: string | null = null): void {
    const line = `data: ${JSON.stringify(frame)}\n\n`;
    for (const [w, sid] of this.writers) {
      if (skipSid !== null && sid === skipSid) continue;
      // a slow reader sheds pushes; the client's catch-up poll covers them
      if ((w.desiredSize ?? 0) < -STREAM_BACKLOG_MAX) continue;
      this.write(w, line);
    }
  }

  closeAll(): void {
    for (const w of this.writers.keys()) w.close().catch(() => {});
    this.writers.clear();
    this.seen.clear();
  }

  /** Live clients post presence tagged with their stream sid every 15 s. */
  markSeen(sid: string): void {
    if (this.seen.has(sid)) this.seen.set(sid, Date.now());
  }

  /** Drops streams whose client has been silent past `maxAgeMs` (a dropped
   *  live client just reconnects). Streams without a sid are never dropped. */
  pruneSilent(maxAgeMs: number): void {
    const cutoff = Date.now() - maxAgeMs;
    for (const [w, sid] of this.writers) {
      if (sid && (this.seen.get(sid) ?? 0) < cutoff) this.drop(w);
    }
  }

  private drop(w: WritableStreamDefaultWriter<Uint8Array>): void {
    const sid = this.writers.get(w);
    this.writers.delete(w);
    if (sid) this.seen.delete(sid);
    w.abort().catch(() => {});
  }

  private write(w: WritableStreamDefaultWriter<Uint8Array>, s: string): void {
    w.write(enc.encode(s)).catch(() => this.drop(w)); // client went away
  }
}

/** Chunked text blobs in a DO's SQLite (values are capped at 2 MB). */
class Blobs {
  constructor(private sql: SqlStorage) {
    sql.exec('CREATE TABLE IF NOT EXISTS blobs(k TEXT NOT NULL, i INTEGER NOT NULL, part TEXT NOT NULL, PRIMARY KEY(k, i))');
  }
  put(k: string, s: string): void {
    this.del(k);
    for (let i = 0, n = 0; n === 0 || i < s.length; i += PART, n++) {
      this.sql.exec('INSERT INTO blobs(k, i, part) VALUES (?, ?, ?)', k, n, s.slice(i, i + PART));
    }
  }
  get(k: string): string {
    return this.sql.exec<{ part: string }>('SELECT part FROM blobs WHERE k = ? ORDER BY i', k).toArray().map((r) => r.part).join('');
  }
  del(k: string): void {
    this.sql.exec('DELETE FROM blobs WHERE k = ?', k);
  }
}

type Meta = { last_activity: number; bytes_used: number; tombstoned: number };

export class Room extends DurableObject<Env> {
  private sql: SqlStorage;
  private blobs: Blobs;
  private streams = new Streams();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta(k INTEGER PRIMARY KEY CHECK (k = 1), last_activity INTEGER NOT NULL, bytes_used INTEGER NOT NULL, tombstoned INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS updates(seq INTEGER PRIMARY KEY AUTOINCREMENT, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS snapshot(k INTEGER PRIMARY KEY CHECK (k = 1), covers INTEGER NOT NULL);`);
    this.blobs = new Blobs(this.sql);
  }

  private meta(): Meta | undefined {
    return this.sql.exec<Meta>('SELECT last_activity, bytes_used, tombstoned FROM meta').toArray()[0];
  }
  private covers(): number | null {
    return this.sql.exec<{ covers: number }>('SELECT covers FROM snapshot').toArray()[0]?.covers ?? null;
  }
  private touch(bytesUsed?: number): void {
    if (bytesUsed === undefined) this.sql.exec('UPDATE meta SET last_activity = ?', Date.now());
    else this.sql.exec('UPDATE meta SET last_activity = ?, bytes_used = ?', Date.now(), bytesUsed);
  }
  private dropUpdatesThrough(seq: number): void {
    this.sql.exec("DELETE FROM blobs WHERE k IN (SELECT 'u' || seq FROM updates WHERE seq <= ?)", seq);
    this.sql.exec('DELETE FROM updates WHERE seq <= ?', seq);
  }
  private clearContent(): void {
    this.sql.exec('DELETE FROM blobs');
    this.sql.exec('DELETE FROM updates');
    this.sql.exec('DELETE FROM snapshot');
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const route = `${req.method} ${url.pathname}`;

    if (route === 'POST /create') {
      this.sql.exec('INSERT OR IGNORE INTO meta(k, last_activity, bytes_used, tombstoned) VALUES (1, ?, 0, 0)', Date.now());
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
      return new Response(null, { status: 201 });
    }

    if (route === 'POST /presence') {
      // hot path at cursor-move rates: memory only, never stored
      const raw = new Uint8Array(await req.arrayBuffer());
      if (!raw.length) return fail(400, 'empty presence');
      if (raw.length > 64 * 1024) return fail(413, 'presence too large');
      const from = url.searchParams.get('from');
      if (from) this.streams.markSeen(from);
      this.streams.send({ t: 'p', blob: b64(raw) }, from && from.length <= 64 ? from : null);
      return json({}, 202);
    }

    if (route === 'GET /guest-pass') return fail(404, 'guest passes are off');

    const m = this.meta();
    if (!m) return fail(404, 'no such room');

    if (route === 'DELETE /') {
      if (!m.tombstoned) {
        this.clearContent();
        this.sql.exec('UPDATE meta SET tombstoned = 1, bytes_used = 0, last_activity = ?', Date.now());
        this.streams.send({ t: 'end' });
        this.streams.closeAll();
      }
      return new Response(null, { status: 204 });
    }

    if (m.tombstoned) return fail(410, 'session ended');

    switch (route) {
      case 'POST /updates': {
        const raw = new Uint8Array(await req.arrayBuffer());
        if (!raw.length) return fail(400, 'empty update');
        if (raw.length > MAX_UPDATE_BYTES) return fail(413, 'update too large');
        if (m.bytes_used + raw.length > ROOM_CAP_BYTES) return fail(413, 'room storage cap reached');
        const blob = b64(raw);
        const seq = this.sql.exec<{ seq: number }>('INSERT INTO updates(size) VALUES (?) RETURNING seq', raw.length).one().seq;
        this.blobs.put(`u${seq}`, blob);
        this.touch(m.bytes_used + raw.length);
        this.streams.send({ t: 'u', seq, blob });
        return json({ seq }, 202);
      }

      case 'GET /updates': {
        const after = Number(url.searchParams.get('after') ?? '0');
        const haveRaw = url.searchParams.get('haveSnap');
        const haveSnap = haveRaw === null ? null : Number(haveRaw);
        if (!Number.isInteger(after) || after < 0 || (haveSnap !== null && (!Number.isInteger(haveSnap) || haveSnap < 0))) {
          return fail(422, 'bad query');
        }
        const out: Record<string, unknown> = {};
        const covers = this.covers();
        let floor = after;
        if (covers !== null && after < covers) {
          if (haveSnap === covers) {
            out.snapshotUnchanged = true;
            out.snapshotCovers = covers;
          } else {
            out.snapshot = { blob: this.blobs.get('s'), coversThroughSeq: covers };
          }
          floor = covers;
        }
        const seqs = this.sql
          .exec<{ seq: number }>('SELECT seq FROM updates WHERE seq > ? ORDER BY seq LIMIT ?', floor, MAX_UPDATES_PER_PAGE)
          .toArray();
        out.snapCovers = covers ?? 0;
        out.updates = seqs.map(({ seq }) => ({ seq, blob: this.blobs.get(`u${seq}`) }));
        out.more = seqs.length === MAX_UPDATES_PER_PAGE;
        out.lastSeq = seqs.length ? seqs[seqs.length - 1]!.seq : floor;
        return json(out);
      }

      case 'POST /snapshot': {
        let blob: unknown, covers: number;
        try {
          const p = (await req.json()) as { blob?: unknown; coversThroughSeq?: unknown };
          blob = p.blob;
          covers = Number(p.coversThroughSeq);
          if (typeof blob !== 'string' || !blob || !Number.isInteger(covers) || covers < 0) throw new Error();
        } catch {
          return fail(400, 'expected {blob, coversThroughSeq}');
        }
        if ((blob as string).length > MAX_UPDATE_BYTES * 8) return fail(413, 'snapshot too large');
        const existing = this.covers();
        if (existing !== null && covers <= existing) return new Response(null, { status: 204 }); // stale compaction
        this.blobs.put('s', blob as string);
        this.sql.exec('INSERT OR REPLACE INTO snapshot(k, covers) VALUES (1, ?)', covers);
        this.dropUpdatesThrough(covers);
        const remaining = this.sql.exec<{ n: number }>('SELECT COALESCE(SUM(size), 0) AS n FROM updates').one().n;
        this.touch(remaining + (blob as string).length);
        return new Response(null, { status: 204 });
      }

      case 'GET /stream': {
        if (this.streams.size >= MAX_STREAMS_PER_ROOM) this.streams.pruneSilent(STREAM_SILENT_MS);
        if (this.streams.size >= MAX_STREAMS_PER_ROOM) return fail(409, 'room is full');
        const last = this.sql.exec<{ s: number | null }>('SELECT MAX(seq) AS s FROM updates').one().s ?? this.covers() ?? 0;
        this.touch();
        const sid = url.searchParams.get('sid');
        return this.streams.open(`event: hello\ndata: {"lastSeq":${last}}\n\n`, sid && sid.length <= 64 ? sid : null, req.signal);
      }
    }
    return fail(404, 'not found');
  }

  async alarm(): Promise<void> {
    const m = this.meta();
    if (!m) return;
    const idleUntil = m.last_activity + ROOM_IDLE_MS;
    if (Date.now() < idleUntil) {
      await this.ctx.storage.setAlarm(idleUntil);
    } else if (m.tombstoned) {
      await this.ctx.storage.deleteAll(); // tombstone has also gone idle: forget the room
    } else {
      // idle room: clients see 410 "session ended"; the tombstone itself goes after another idle period
      this.clearContent();
      this.sql.exec('UPDATE meta SET tombstoned = 1, bytes_used = 0, last_activity = ?', Date.now());
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
    }
  }
}

export class Mailbox extends DurableObject<Env> {
  private sql: SqlStorage;
  private blobs: Blobs;
  private streams = new Streams();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, created INTEGER NOT NULL)');
    this.blobs = new Blobs(this.sql);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    switch (`${req.method} ${url.pathname}`) {
      case 'POST /messages': {
        const { msgId, body } = (await req.json()) as { msgId: string; body: string };
        const now = Date.now();
        this.sql.exec('INSERT INTO messages(id, created) VALUES (?, ?)', msgId, now);
        this.blobs.put(msgId, body);
        if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + TTL_MS);
        this.streams.send({ ...JSON.parse(body), msgId, receivedAt: now });
        return json({ msgId }, 202);
      }
      case 'GET /messages': {
        const rows = this.sql
          .exec<{ id: string; created: number }>('SELECT id, created FROM messages WHERE created >= ? ORDER BY created LIMIT ?', Date.now() - TTL_MS, MAX_PER_POLL)
          .toArray();
        return json({ messages: rows.map((r) => ({ ...JSON.parse(this.blobs.get(r.id)), msgId: r.id, receivedAt: r.created })) });
      }
      case 'GET /stream':
        return this.streams.open('event: hello\ndata: {}\n\n', null, req.signal);
      case 'DELETE /messages': {
        const id = url.searchParams.get('id') ?? '';
        this.sql.exec('DELETE FROM messages WHERE id = ?', id);
        this.blobs.del(id);
        return new Response(null, { status: 204 });
      }
    }
    return fail(404, 'not found');
  }

  async alarm(): Promise<void> {
    const cutoff = Date.now() - TTL_MS;
    this.sql.exec('DELETE FROM blobs WHERE k IN (SELECT id FROM messages WHERE created < ?)', cutoff);
    this.sql.exec('DELETE FROM messages WHERE created < ?', cutoff);
    const oldest = this.sql.exec<{ c: number | null }>('SELECT MIN(created) AS c FROM messages').one().c;
    if (oldest !== null) await this.ctx.storage.setAlarm(oldest + TTL_MS);
  }
}

async function readMessageBody(req: Request): Promise<Response | Record<string, unknown>> {
  const raw = await req.arrayBuffer();
  if (raw.byteLength > MAX_COMPRESSED_BYTES) return fail(413, 'payload too large');
  let data: ArrayBuffer = raw;
  if ((req.headers.get('content-encoding') ?? '').toLowerCase().includes('gzip')) {
    try {
      data = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    } catch {
      return fail(400, 'invalid gzip body');
    }
  }
  if (data.byteLength > MAX_BYTES) return fail(413, 'payload too large');
  try {
    const payload: unknown = data.byteLength ? JSON.parse(new TextDecoder().decode(data)) : {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail(400, 'invalid payload');
    return payload as Record<string, unknown>;
  } catch {
    return fail(400, 'invalid json');
  }
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');

  if (path === '/relay/health') return json({ ok: true });
  if (path === '/relay/plugin-allowlist') {
    const raw = env.RELAY_PLUGIN_ALLOWLIST ?? 'shreerammodi/ebb,shreerammodi/cardmirror-ebb-plugin';
    const repos = [...new Set(raw.split(',').map((r) => r.trim().toLowerCase()).filter(Boolean))].sort();
    return json({ schema: 1, repos });
  }

  if (!env.RELAY_TOKEN) return fail(500, 'RELAY_TOKEN not configured on server');
  const auth = req.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) return fail(401, 'Missing bearer token');
  if (!tokenOk(auth, env.RELAY_TOKEN)) return fail(401, 'Invalid relay token');

  if (path === '/relay/rooms' && req.method === 'POST') {
    const roomId = crypto.randomUUID().replace(/-/g, '');
    await env.ROOM.get(env.ROOM.idFromName(roomId)).fetch('https://do/create', { method: 'POST' });
    return json({ roomId }, 201);
  }
  const room = path.match(/^\/relay\/rooms\/([^/]+)(\/[a-z-]+)?$/);
  if (room) {
    const id = room[1]!;
    if (!ID_RE.test(id)) return fail(404, 'no such room');
    const sub = room[2] ?? '/';
    return env.ROOM.get(env.ROOM.idFromName(id)).fetch(new Request(`https://do${sub}${url.search}`, req), { signal: req.signal });
  }

  const box = (recipient: string) => env.MAILBOX.get(env.MAILBOX.idFromName(recipient));
  if (path === '/relay/messages' && req.method === 'POST') {
    const payload = await readMessageBody(req);
    if (payload instanceof Response) return payload;
    const recipient = payload.recipientCode;
    if (typeof recipient !== 'string' || !recipient) return fail(400, 'missing recipientCode');
    // the msgId carries its mailbox so DELETE /messages/{id} can find it
    const msgId = `${b64url(recipient)}.${crypto.randomUUID().replace(/-/g, '')}`;
    return box(recipient).fetch('https://do/messages', { method: 'POST', body: JSON.stringify({ msgId, body: JSON.stringify(payload) }) });
  }
  if ((path === '/relay/messages' || path === '/relay/stream') && req.method === 'GET') {
    const recipient = url.searchParams.get('recipient');
    if (!recipient) return fail(422, 'recipient required');
    return box(recipient).fetch(`https://do${path.slice('/relay'.length)}`, { signal: req.signal });
  }
  const del = path.match(/^\/relay\/messages\/([^/]+)$/);
  if (del && req.method === 'DELETE') {
    const msgId = decodeURIComponent(del[1]!);
    const recipient = unb64url(msgId.split('.')[0] ?? '');
    if (recipient) await box(recipient).fetch(`https://do/messages?id=${encodeURIComponent(msgId)}`, { method: 'DELETE' });
    return new Response(null, { status: 204 });
  }

  return fail(404, 'not found');
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }), req);
    try {
      return withCors(await route(req, env), req);
    } catch (e) {
      console.error('[relay]', e instanceof Error ? e.message : 'error'); // never log payloads
      return withCors(fail(503, 'relay busy, retry shortly'), req);
    }
  },
} satisfies ExportedHandler<Env>;
