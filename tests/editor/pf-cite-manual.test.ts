// @vitest-environment jsdom
/** Create PF Cite's fallbacks: "By …" bylines, the fill-in form's parsing, and its one-line reason. */

import { describe, expect, it } from 'vitest';
import { bylineAuthors, extractPageMetadata, manualReason } from '../../src/editor/ai/pf-cite.js';
import { parseAuthorsField, parseQualsField } from '../../src/editor/ai/cite-manual-form.js';

describe('bylineAuthors', () => {
  it('reads a plain By line', () => {
    expect(bylineAuthors('Opinion | By Jane Smith Updated March 3')).toEqual(['Jane Smith']);
    expect(bylineAuthors('By José Ortega-Ruiz and Mary O’Neil')).toEqual(['José Ortega-Ruiz', 'Mary O’Neil']);
    expect(bylineAuthors('nothing here by lowercase words')).toEqual([]);
  });
  it('fills the author when the page markup has none', () => {
    const html = '<html><head><title>Rates rise</title></head><body><p>By Ana Lopez</p><article><p>Text.</p></article></body></html>';
    expect(extractPageMetadata(html, 'https://example.com/a').authors).toEqual(['Ana Lopez']);
  });
});

describe('fill-in form parsing', () => {
  it('splits authors on commas and "and"', () => {
    expect(parseAuthorsField('Jane Smith, John Doe and Ann Lee')).toEqual(['Jane Smith', 'John Doe', 'Ann Lee']);
    expect(parseAuthorsField('  ')).toEqual([]);
  });
  it('lines qualifications up with authors', () => {
    expect(parseQualsField('Fellow at X\n', 2)).toEqual(['Fellow at X', '']);
    expect(parseQualsField('a\nb\nc', 1)).toEqual(['a']);
  });
});

describe('manualReason', () => {
  const meta = {
    url: 'https://example.com', title: '', publication: 'Example', authors: ['Jane Smith'], published: '',
    description: '', bylineText: '', excerpt: '', authorLinks: [], bioText: '',
  };
  it('names what is missing', () => {
    expect(manualReason(meta, [''])).toBe('Margin read the page but couldn’t find qualifications, the title and the date. Fill in what’s missing.');
  });
  it('says when the page could not be read', () => {
    expect(manualReason(meta, [], 'The site answered 403.')).toContain('(The site answered 403)');
  });
});
