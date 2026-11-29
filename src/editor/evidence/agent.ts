/**
 * Evidence Search: "find me a card that says X" → one ranked list of
 * cards from two sources, cut and formatted as their authors cut them.
 *
 *   - Logos: a public full-text index of wiki cards. No sign-in, fast,
 *     searched on every query.
 *   - OpenCaselist: when signed in, the chosen caselist's files are
 *     searched, opened and split into cards.
 *
 * With AI on, the request is first turned into a few keyword searches
 * (run on both sources), and the merged pool is ranked by a model that
 * reads each card's text and says in a line why it fits. With AI off
 * the same pipeline ranks on keywords and agreement across searches.
 *
 * Logos answers in a few seconds, so its results show first and the
 * list is re-ranked once OpenCaselist has been read.
 */

import { aiConfigured, activeApiKey, callLlm } from '../ai/llm.js';
import {
  CaselistError,
  activeCaselist,
  cardsInFile,
  scoreCard,
  search,
  signedIn,
  terms,
  type FoundCard,
  type SearchHit,
} from './caselist.js';
import { logosCard, searchLogos, type LogosHit } from './logos.js';
import { researchApi } from '../host/electron-host.js';

export interface EvidenceResult {
  key: string;
  tag: string;
  cite: string;
  /** Card text to preview (Logos: the highlighted words). */
  text: string;
  /** "Northwestern · College policy ’25 · Neg" or the caselist file. */
  meta: string;
  source: 'Logos' | 'OpenCaselist';
  why: string;
  /** The full card, formatting intact. */
  load(): Promise<FoundCard>;
}

export interface AgentRequest {
  /** What the debater is looking for, in their words. */
  ask: string;
}

export type AgentProgress = (step: string) => void;

const MAX_FILES = 4;
const MAX_RESULTS = 30;
const RANK_POOL = 30;

function section(text: string, name: string): string[] {
  const m = new RegExp(`\\[\\[\\s*${name}\\s*\\]\\]([\\s\\S]*?)(?:\\[\\[|$)`, 'i').exec(text);
  return (m?.[1] ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•]\s+/, '').trim())
    .filter(Boolean);
}

async function ask(system: string, user: string): Promise<string> {
  const reply = await callLlm({ apiKey: activeApiKey(), system, maxTokens: 1500, messages: [{ role: 'user', content: user }] });
  return reply.text;
}

const PLAN_PROMPT = `You help a high school debater find evidence in debate wikis searched by keyword.
Write 2 to 4 short keyword searches (2-5 words each) that would surface cards making the requested claim. Prefer the distinctive nouns a card's tag or text would use. No quotes, no boolean operators.
Reply exactly:
[[QUERIES]]
<one search per line>
[[END]]`;

const FILES_PROMPT = `You pick which OpenCaselist files to open. Each hit shows its file path and a text snippet. Choose up to ${MAX_FILES} files most likely to contain a card making the requested claim. Prefer files whose snippet shows that claim.
Reply exactly:
[[FILES]]
<hit numbers, one per line>
[[END]]`;

const RANK_PROMPT = `You are a debate coach choosing evidence. Each numbered card shows its tag, cite and its text. Pick up to 8 cards that best prove the requested claim, best first. Judge by what the card text actually says, not just the tag. Prefer recent, well-qualified authors. Skip cards that don't fit.
For each pick give one short line saying what it proves.
Reply exactly:
[[PICKS]]
<number> | <why>
[[END]]`;

const DIVISIONS: Record<string, string> = {
  hspolicy: 'HS policy',
  hsld: 'HS LD',
  hspf: 'HS PF',
  ndtceda: 'College policy',
  nfald: 'NFA LD',
};

function logosMeta(h: LogosHit): string {
  const side = h.side === 'A' ? 'Aff' : h.side === 'N' ? 'Neg' : '';
  const div = DIVISIONS[h.division] ?? h.division;
  return [h.school, [div, h.year ? `’${h.year}` : ''].filter(Boolean).join(' '), side].filter(Boolean).join(' · ');
}

function fromLogos(h: LogosHit): EvidenceResult {
  return {
    key: `logos:${h.id}`,
    tag: h.tag,
    cite: h.cite,
    text: h.text,
    meta: logosMeta(h),
    source: 'Logos',
    why: '',
    load: () => logosCard(h),
  };
}

function fromCaselist(c: FoundCard): EvidenceResult {
  return {
    key: c.key,
    tag: c.tag,
    cite: c.cite,
    text: c.body,
    meta: c.source.split('/').slice(-2).join(' · '),
    source: 'OpenCaselist',
    why: '',
    load: async () => c,
  };
}

/** Same card cut by two teams: same tag start and same author. */
function dedupeKey(r: EvidenceResult): string {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `${norm(r.tag).slice(0, 60)}|${norm(r.cite).split(' ')[0] ?? ''}`;
}

/** Keyword relevance plus how many of the searches found it (and how
 *  high), so a card several phrasings agree on rises. */
export function rankResults(list: EvidenceResult[], words: readonly string[], votes: Map<string, number>): EvidenceResult[] {
  const seen = new Set<string>();
  const unique = list.filter((r) => {
    const k = dedupeKey(r);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const score = (r: EvidenceResult) =>
    scoreCard({ tag: r.tag, cite: r.cite, body: r.text }, words) +
    (votes.get(r.key) ?? 0) * 20;
  return unique
    .map((r, i) => ({ r, s: score(r), i }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.r);
}

async function searchAllLogos(queries: string[], votes: Map<string, number>): Promise<EvidenceResult[]> {
  const lists = await Promise.all(queries.map((q) => searchLogos(q).then((r) => r.hits).catch(() => null)));
  if (lists.every((l) => l === null)) throw new Error('Couldn’t reach Logos.');
  const byId = new Map<string, EvidenceResult>();
  for (const list of lists) {
    (list ?? []).forEach((h, rank) => {
      const r = byId.get(`logos:${h.id}`) ?? fromLogos(h);
      byId.set(r.key, r);
      // Reciprocal-rank fusion across the searches.
      votes.set(r.key, (votes.get(r.key) ?? 0) + 1 / (10 + rank));
    });
  }
  return [...byId.values()];
}

async function searchCaselist(queries: string[], words: readonly string[], useAi: boolean, ask0: string, progress: AgentProgress): Promise<EvidenceResult[]> {
  const shard = await activeCaselist();
  const hitLists = await Promise.all(
    queries.map((q) =>
      search(q, shard).catch((e: unknown) => {
        if (e instanceof CaselistError && e.needsSignIn) throw e;
        return [] as SearchHit[];
      }),
    ),
  );
  const byPath = new Map<string, SearchHit>();
  for (const list of hitLists) for (const h of list) if (!byPath.has(h.path)) byPath.set(h.path, h);
  const hits = [...byPath.values()].filter((h) => /\.docx$/i.test(h.path));
  if (hits.length === 0) return [];

  let files = hits.slice(0, MAX_FILES);
  if (useAi && hits.length > MAX_FILES) {
    const listing = hits
      .slice(0, 30)
      .map((h, i) => `${i + 1}. ${h.path}\n   ${h.content.replace(/\s+/g, ' ').slice(0, 240)}`)
      .join('\n');
    const nums = section(await ask(FILES_PROMPT, `Looking for: ${ask0}\n\nHits:\n${listing}`), 'FILES')
      .map((l) => Number.parseInt(l, 10) - 1)
      .filter((i) => i >= 0 && i < hits.length);
    if (nums.length > 0) files = [...new Set(nums)].slice(0, MAX_FILES).map((i) => hits[i]!);
  }
  progress(`Opening ${files.length} caselist file${files.length === 1 ? '' : 's'}…`);
  const cards = (await Promise.all(files.map((f) => cardsInFile(f.path).catch(() => [] as FoundCard[])))).flat();
  return cards.filter((c) => scoreCard(c, words) > 0).map(fromCaselist);
}

/** Model re-rank of the top of the pool; picks first, the rest after. */
async function aiRank(askText: string, pool: EvidenceResult[]): Promise<EvidenceResult[]> {
  const top = pool.slice(0, RANK_POOL);
  const listing = top
    .map((c, i) => `${i + 1}. TAG: ${c.tag}\n   CITE: ${c.cite.slice(0, 160)}\n   TEXT: ${c.text.replace(/\s+/g, ' ').slice(0, 450)}`)
    .join('\n');
  const picks: EvidenceResult[] = [];
  for (const line of section(await ask(RANK_PROMPT, `Looking for: ${askText}\n\nCards:\n${listing}`), 'PICKS')) {
    const m = /^(\d+)\s*[|:.-]?\s*(.*)$/.exec(line);
    const r = m ? top[Number(m[1]) - 1] : undefined;
    if (r && !picks.includes(r)) picks.push({ ...r, why: m?.[2]?.trim() ?? '' });
  }
  const picked = new Set(picks.map((p) => p.key));
  return [...picks, ...pool.filter((r) => !picked.has(r.key))];
}

/**
 * Run a search. `onResults` fires with the list so far (Logos first,
 * then the merged list); the promise resolves with the final list.
 * `notes` collects per-source problems that didn't stop the search.
 */
export async function runEvidenceSearch(
  req: AgentRequest,
  progress: AgentProgress,
  onResults: (list: EvidenceResult[]) => void,
  notes: string[] = [],
): Promise<EvidenceResult[]> {
  const useAi = aiConfigured();
  let queries = [req.ask];
  if (useAi) {
    progress('Planning searches…');
    try {
      const planned = section(await ask(PLAN_PROMPT, `Looking for: ${req.ask}`), 'QUERIES').slice(0, 4);
      if (planned.length > 0) queries = [req.ask, ...planned.filter((q) => q.toLowerCase() !== req.ask.toLowerCase())].slice(0, 4);
    } catch {
      /* plan is optional: search the words as typed */
    }
  }
  const words = terms(queries.join(' '));
  const votes = new Map<string, number>();
  const caselistOn = !!researchApi() && (await signedIn());

  progress(`Searching ${caselistOn ? 'Logos and OpenCaselist' : 'Logos'}…`);
  let logos: EvidenceResult[] = [];
  let caselist: EvidenceResult[] = [];
  const logosTask = searchAllLogos(queries, votes).then((list) => {
    logos = list;
    onResults(rankResults(logos, words, votes).slice(0, MAX_RESULTS));
    if (caselistOn) progress('Reading OpenCaselist…');
  });
  const caselistTask = caselistOn
    ? searchCaselist(queries, words, useAi, req.ask, progress).then((list) => {
        caselist = list;
      })
    : Promise.resolve();
  const [l, c] = await Promise.allSettled([logosTask, caselistTask]);
  if (l.status === 'rejected') notes.push(l.reason instanceof Error ? l.reason.message : String(l.reason));
  if (c.status === 'rejected') {
    if (c.reason instanceof CaselistError && c.reason.needsSignIn) throw c.reason;
    notes.push(`OpenCaselist: ${c.reason instanceof Error ? c.reason.message : String(c.reason)}`);
  }
  if (l.status === 'rejected' && (c.status === 'rejected' || !caselistOn)) throw new Error(notes.join(' '));

  let list = rankResults([...caselist, ...logos], words, votes);
  if (useAi && list.length > 1) {
    progress(`Comparing the top ${Math.min(list.length, RANK_POOL)} cards…`);
    list = await aiRank(req.ask, list).catch(() => list);
  }
  return list.slice(0, MAX_RESULTS);
}

/** Next page of Logos results for the words as typed. */
export async function moreFromLogos(query: string, cursor: number): Promise<{ list: EvidenceResult[]; cursor: number }> {
  const { hits, cursor: next } = await searchLogos(query, cursor);
  return { list: hits.map(fromLogos), cursor: next };
}
