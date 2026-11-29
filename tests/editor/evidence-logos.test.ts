import { describe, expect, it } from 'vitest';
import { cardNodeFromLogos } from '../../src/editor/evidence/logos.js';
import { rankResults, type EvidenceResult } from '../../src/editor/evidence/agent.js';
import { seasonSuffixes } from '../../src/editor/evidence/caselist.js';

describe('cardNodeFromLogos', () => {
  it('maps body ranges (offset 2) to marks, emphasis over underline', () => {
    const card = cardNodeFromLogos({
      tag: 'Warming bad',
      cite: 'Smith 24, professor',
      cite_emphasis: '[[0, 8]]',
      body: JSON.stringify(['', 'hello world today']),
      underlines: [[3, 0, 11]],
      emphasis: [[3, 6, 11]],
      highlights: [[3, 0, 5]],
    });
    expect(card.type.name).toBe('card');
    expect(card.child(0).textContent).toBe('Warming bad');
    const cite = card.child(1);
    expect(cite.firstChild!.text).toBe('Smith 24');
    expect(cite.firstChild!.marks.map((m) => m.type.name)).toContain('cite_mark');
    expect(card.childCount).toBe(3); // empty first paragraph skipped
    const runs: [string, string[]][] = [];
    card.child(2).forEach((t) => runs.push([t.text!, t.marks.map((m) => m.type.name).sort()]));
    expect(runs[0]).toEqual(['hello', ['highlight', 'underline_mark']]);
    expect(runs[1]).toEqual([' ', ['underline_mark']]);
    expect(runs[2]).toEqual(['world', ['emphasis_mark']]);
    expect(runs[3]).toEqual([' today', []]);
  });
});

describe('rankResults', () => {
  const r = (key: string, tag: string, cite: string): EvidenceResult => ({
    key, tag, cite, text: '', meta: '', source: 'Logos', why: '', load: async () => { throw new Error(); },
  });
  it('dedupes same tag+author and lets search agreement lift a card', () => {
    const list = [r('a', 'Nuclear war causes extinction', 'Smith 22'), r('b', 'Nuclear war causes extinction', 'Smith 22'), r('c', 'Nuclear war causes extinction', 'Jones 21')];
    const out = rankResults(list, ['nuclear'], new Map([['c', 1]]));
    expect(out.map((x) => x.key)).toEqual(['c', 'a']);
  });
});

describe('seasonSuffixes', () => {
  it('names the season by its start year', () => {
    expect(seasonSuffixes(new Date(2026, 10, 28))).toEqual(['26', '25']);
    expect(seasonSuffixes(new Date(2027, 2, 1))).toEqual(['26', '25']);
  });
});
