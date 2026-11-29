/**
 * Logos (logos-debate.duckdns.org, the backend of tvergho/logos-web):
 * a public full-text index of cards from OpenCaselist and other debate
 * wikis. No sign-in. The API sends CORS headers for any origin, so the
 * renderer calls it directly.
 *
 * A card comes back as plain paragraphs plus [paragraph, start, end]
 * ranges for highlighting, underlining and emphasis; cardNodeFromLogos
 * rebuilds that as a real card node with the same marks.
 */

import type { Mark, Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../schema/index.js';
import type { FoundCard } from './caselist.js';

const LOGOS_API = 'https://logos-debate.duckdns.org';

export interface LogosHit {
  id: string;
  tag: string;
  cite: string;
  /** The highlighted words of the card, run together. */
  text: string;
  school: string;
  side: string;
  division: string;
  year: string;
  /** OpenCaselist path of the file the card came from, when known. */
  path: string;
}

export interface LogosCardJson {
  id?: string;
  tag?: string;
  cite?: string;
  cite_emphasis?: unknown;
  body?: unknown;
  highlights?: unknown;
  underlines?: unknown;
  emphasis?: unknown;
  filename?: string;
  school?: string;
  division?: string;
  year?: string | number;
}

type Range = [number, number, number];

async function getJson(path: string): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25_000);
  try {
    const res = await fetch(`${LOGOS_API}${path}`, { signal: ctl.signal });
    if (!res.ok) throw new Error(`Logos answered ${res.status}.`);
    return await res.json();
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new Error('Logos took too long to answer.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Some fields arrive JSON-encoded as strings ("[[0, 9]]"). */
function parseMaybe(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function str(v: unknown): string {
  return v == null ? '' : String(v);
}

function pathFromDownload(url: string): string {
  try {
    return new URL(url).searchParams.get('path') ?? '';
  } catch {
    return '';
  }
}

export async function searchLogos(query: string, cursor = 0): Promise<{ hits: LogosHit[]; cursor: number }> {
  type Page = { results?: unknown; cursor?: unknown };
  const url = `/query?search=${encodeURIComponent(query)}&cursor=${cursor}`;
  let data = (await getJson(url)) as Page;
  // Logos sometimes answers a first search with zero results while its index
  // warms up; the same search a moment later finds cards.
  if (cursor === 0 && !(Array.isArray(data.results) && data.results.length)) data = (await getJson(url)) as Page;
  const hits: LogosHit[] = [];
  for (const raw of Array.isArray(data.results) ? data.results : []) {
    const r = raw as Record<string, unknown>;
    const id = str(r['id']);
    if (!id) continue;
    hits.push({
      id,
      tag: str(r['tag']).trim(),
      cite: str(r['cite']).trim(),
      text: str(r['highlighted_text']).replace(/\s+/g, ' ').trim(),
      school: str(r['school']),
      side: str(r['side']),
      division: str(r['division']),
      year: str(r['year']),
      path: pathFromDownload(str(r['download_url'])),
    });
  }
  return { hits, cursor: Number(data.cursor) || cursor + hits.length };
}

function ranges(v: unknown): Range[] {
  const list = parseMaybe(v);
  if (!Array.isArray(list)) return [];
  return list.filter(
    (r): r is Range => Array.isArray(r) && r.length === 3 && r.every((n) => typeof n === 'number'),
  );
}

/** Text with marks over character ranges, as runs of text nodes. */
function markedText(text: string, layers: { marks: Mark[]; spans: [number, number][] }[]): PMNode[] {
  if (!text) return [];
  const at: (readonly Mark[])[] = Array.from({ length: text.length }, () => []);
  for (const { marks, spans } of layers) {
    for (const [s, e] of spans) {
      for (let i = Math.max(0, s); i < Math.min(text.length, e); i++) {
        for (const m of marks) at[i] = m.addToSet(at[i]!);
      }
    }
  }
  const out: PMNode[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || !sameMarks(at[i]!, at[start]!)) {
      out.push(schema.text(text.slice(start, i), at[start]));
      start = i;
    }
  }
  return out;
}

function sameMarks(a: readonly Mark[], b: readonly Mark[]): boolean {
  return a.length === b.length && a.every((m, i) => m.eq(b[i]!));
}

/** Logos numbers paragraphs with the tag as 0 and the cite as 1, so the
 *  body's first paragraph is 2. */
const BODY_OFFSET = 2;

export function cardNodeFromLogos(card: LogosCardJson): PMNode {
  const body = (parseMaybe(card.body) as unknown[] | undefined ?? []).map(str);
  const hl = ranges(card.highlights);
  const ul = ranges(card.underlines);
  const em = ranges(card.emphasis);
  const spansFor = (list: Range[], p: number) =>
    list.filter((r) => r[0] - BODY_OFFSET === p).map((r) => [r[1], r[2]] as [number, number]);

  const n = schema.nodes;
  const m = schema.marks;
  const underline = m['underline_mark']!.create();
  const emphasis = m['emphasis_mark']!.create();
  const highlight = m['highlight']!.create({ color: 'yellow' });
  const citeMark = m['cite_mark']!.create();

  const citeSpans = (parseMaybe(card.cite_emphasis) as unknown[] | undefined ?? [])
    .filter((r): r is [number, number] => Array.isArray(r) && r.length === 2 && r[1] > r[0]);

  const paras: PMNode[] = [];
  body.forEach((text, p) => {
    if (!text.trim()) return;
    // Underline, then emphasis on top: the two marks exclude each other,
    // so emphasis wins where both are set, as in Verbatim.
    paras.push(
      n['card_body']!.create(
        null,
        markedText(text, [
          { marks: [underline], spans: spansFor(ul, p) },
          { marks: [emphasis], spans: spansFor(em, p) },
          { marks: [highlight], spans: spansFor(hl, p) },
        ]),
      ),
    );
  });

  return n['card']!.create(null, [
    n['tag']!.create({ id: newHeadingId() }, card.tag ? schema.text(card.tag.trim()) : null),
    n['cite_paragraph']!.create(null, markedText(str(card.cite).trim(), [{ marks: [citeMark], spans: citeSpans }])),
    ...paras,
  ]);
}

const cardCache = new Map<string, Promise<FoundCard>>();

/** The full card for a hit, as a FoundCard ready to insert. Cached. */
export function logosCard(hit: LogosHit): Promise<FoundCard> {
  let p = cardCache.get(hit.id);
  if (!p) {
    p = (async () => {
      const json = (await getJson(`/card?id=${encodeURIComponent(hit.id)}`)) as LogosCardJson;
      const node = cardNodeFromLogos(json);
      const body = ((parseMaybe(json.body) as unknown[] | undefined) ?? []).map(str).filter((t) => t.trim());
      return {
        key: `logos:${hit.id}`,
        tag: str(json.tag).trim() || hit.tag,
        cite: str(json.cite).trim() || hit.cite,
        body: body.join('\n'),
        section: '',
        source: hit.path || str(json.filename),
        node,
      };
    })();
    p.catch(() => cardCache.delete(hit.id));
    cardCache.set(hit.id, p);
  }
  return p;
}
