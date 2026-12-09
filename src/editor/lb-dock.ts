/**
 * The right-hand dock: Evidence Search. One box searches Logos (public,
 * no sign-in) and, when signed in, OpenCaselist; results come back as one
 * ranked list, and the chosen card is inserted (formatting intact) after
 * the caret's block.
 */

import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { settings } from './settings.js';
import { greeting as homeGreeting } from './welcome.js';
import { showToast } from './toast.js';
import { researchApi } from './host/electron-host.js';
import { CaselistError, activeCaselist, insertableCard, signIn, signOut, signedIn, type FoundCard } from './evidence/caselist.js';
import { moreFromLogos, runEvidenceSearch, type EvidenceResult } from './evidence/agent.js';

let getView: () => EditorView | null = () => null;
let dock: HTMLElement | null = null;
let pane: HTMLElement;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ─── Shell ───────────────────────────────────────────────────────────

function ensureDock(): HTMLElement {
  if (dock) return dock;
  dock = el('aside', 'lb-dock');
  dock.id = 'lb-dock';
  dock.setAttribute('aria-label', 'Evidence');
  dock.hidden = true;

  const head = el('div', 'lb-dock-head');
  const title = el('h2', 'lb-dock-title', 'Evidence');
  const close = el('button', 'lb-icon-btn', '×');
  close.type = 'button';
  close.title = 'Close';
  close.setAttribute('aria-label', 'Close evidence search');
  close.addEventListener('click', closeDock);
  head.append(title, close);

  pane = el('div', 'lb-pane');
  dock.append(head, pane);
  document.body.append(dock);
  buildEvidencePane();
  return dock;
}

export function openDock(): void {
  ensureDock().hidden = false;
  document.body.classList.add('lb-dock-open');
  void refreshSignIn();
  queueMicrotask(() => queryInput.focus());
}

export function closeDock(): void {
  if (dock) dock.hidden = true;
  document.body.classList.remove('lb-dock-open');
}

export function dockOpen(): boolean {
  return !!dock && !dock.hidden;
}

// ─── Evidence Search ─────────────────────────────────────────────────

let queryInput: HTMLTextAreaElement;
let progressLine: HTMLElement;
let results: HTMLElement;
let moreBtn: HTMLButtonElement;
let sourceBox: HTMLElement;
let busy = false;
let lastQuery = '';
let logosCursor = 0;
let shownKeys = new Set<string>();

function setQuery(q: string): void {
  if (queryInput) queryInput.value = q;
}

function buildEvidencePane(): void {
  const form = el('form', 'lb-search');
  queryInput = el('textarea', 'lb-input lb-query');
  queryInput.rows = 2;
  queryInput.placeholder = 'What should the card say? “tariffs raise consumer prices”';
  queryInput.setAttribute('aria-label', 'What the card should say');
  queryInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  const find = el('button', 'lb-btn', 'Search');
  find.type = 'submit';
  form.append(queryInput, find);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void runSearch(queryInput.value.trim());
  });

  progressLine = el('div', 'lb-progress');
  progressLine.setAttribute('role', 'status');
  progressLine.setAttribute('aria-live', 'polite');
  results = el('div', 'lb-results');
  moreBtn = el('button', 'lb-btn-small lb-more', 'More results');
  moreBtn.type = 'button';
  moreBtn.hidden = true;
  moreBtn.addEventListener('click', () => void loadMore());
  sourceBox = el('div', 'lb-sources');

  pane.append(form, progressLine, results, moreBtn, sourceBox);
}

/** The sources footer: Logos is always on; OpenCaselist is added by
 *  signing in (desktop app only). */
async function refreshSignIn(): Promise<void> {
  if (!dock) return;
  sourceBox.replaceChildren(el('div', 'lb-sources-label', 'Sources'));
  const logos = el('div', 'lb-source');
  logos.append(el('span', 'lb-source-dot lb-on'), el('span', 'lb-source-name', 'Logos'), el('span', 'lb-source-note', 'Public card index'));
  sourceBox.append(logos);

  const cl = el('div', 'lb-source');
  const dot = el('span', 'lb-source-dot');
  cl.append(dot, el('span', 'lb-source-name', 'OpenCaselist'));
  sourceBox.append(cl);
  if (!researchApi()) {
    cl.append(el('span', 'lb-source-note', 'In the desktop app'));
    return;
  }
  if (await signedIn()) {
    dot.classList.add('lb-on');
    const chip = el('input', 'lb-caselist-chip');
    chip.type = 'text';
    chip.spellcheck = false;
    chip.placeholder = 'caselist';
    chip.setAttribute('aria-label', 'Caselist to search');
    chip.title = 'Caselist to search (for example hspf26). Clear it to use the newest Public Forum caselist.';
    chip.value = settings.get('caselistSlug');
    activeCaselist()
      .then((slug) => {
        chip.value = slug;
      })
      .catch(() => {});
    chip.addEventListener('change', () => {
      const v = chip.value.trim().toLowerCase();
      if (/^[\w-]{0,40}$/.test(v)) settings.set('caselistSlug', v);
    });
    const out = el('button', 'lb-link-btn', 'Sign out');
    out.type = 'button';
    out.addEventListener('click', () => void signOut().then(refreshSignIn));
    cl.append(chip, out);
    return;
  }
  const add = el('button', 'lb-link-btn', 'Sign in');
  add.type = 'button';
  cl.append(el('span', 'lb-source-note', 'Off'), add);
  add.addEventListener('click', () => {
    add.remove();
    sourceBox.append(signInForm());
  });
}

function signInForm(): HTMLElement {
  const form = el('form', 'lb-signin');
  form.append(el('p', 'lb-muted', 'Your Tabroom email and password go straight to OpenCaselist. Margin keeps only the session, encrypted on this computer.'));
  const email = el('input', 'lb-input');
  email.type = 'email';
  email.placeholder = 'Tabroom email';
  email.autocomplete = 'username';
  email.setAttribute('aria-label', 'Tabroom email');
  const pass = el('input', 'lb-input');
  pass.type = 'password';
  pass.placeholder = 'Password';
  pass.autocomplete = 'current-password';
  pass.setAttribute('aria-label', 'Tabroom password');
  const go = el('button', 'lb-btn-small', 'Sign in');
  go.type = 'submit';
  const err = el('p', 'lb-error');
  err.setAttribute('role', 'alert');
  form.append(email, pass, go, err);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    err.textContent = '';
    go.disabled = true;
    go.textContent = 'Signing in…';
    signIn(email.value.trim(), pass.value)
      .then(() => refreshSignIn())
      .catch((x: unknown) => {
        err.textContent = x instanceof Error ? x.message : String(x);
        go.disabled = false;
        go.textContent = 'Sign in';
      });
  });
  queueMicrotask(() => email.focus());
  return form;
}

function showResults(list: EvidenceResult[]): void {
  results.replaceChildren(...list.map(resultCard));
  shownKeys = new Set(list.map((r) => r.key));
}

async function runSearch(q: string): Promise<void> {
  if (busy || !q) return;
  busy = true;
  lastQuery = q;
  logosCursor = 0;
  moreBtn.hidden = true;
  results.replaceChildren();
  progressLine.textContent = 'Starting…';
  progressLine.classList.add('lb-working');
  const notes: string[] = [];
  try {
    const list = await runEvidenceSearch({ ask: q }, (step) => {
      progressLine.textContent = step;
    }, showResults, notes);
    showResults(list);
    progressLine.textContent = list.length
      ? `${list.length} card${list.length === 1 ? '' : 's'}${notes.length ? ` · ${notes.join(' ')}` : ''}`
      : 'No matching cards. Try other words.';
    // shortcut: assumes Logos pages by 100 (it does today); read its cursor if that changes.
    logosCursor = 100;
    moreBtn.hidden = list.length === 0;
  } catch (e) {
    progressLine.textContent = e instanceof Error ? e.message : String(e);
    if (e instanceof CaselistError && e.needsSignIn) await refreshSignIn();
  } finally {
    busy = false;
    progressLine.classList.remove('lb-working');
  }
}

async function loadMore(): Promise<void> {
  if (busy || !lastQuery) return;
  busy = true;
  moreBtn.textContent = 'Loading…';
  try {
    const { list, cursor } = await moreFromLogos(lastQuery, logosCursor);
    logosCursor = cursor;
    const fresh = list.filter((r) => !shownKeys.has(r.key));
    for (const r of fresh) {
      shownKeys.add(r.key);
      results.append(resultCard(r));
    }
    moreBtn.hidden = list.length === 0;
  } catch (e) {
    progressLine.textContent = e instanceof Error ? e.message : String(e);
  } finally {
    busy = false;
    moreBtn.textContent = 'More results';
  }
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function resultCard(r: EvidenceResult): HTMLElement {
  const box = el('article', 'lb-result');
  box.append(el('div', 'lb-result-tag', r.tag || '(untagged)'));
  if (r.cite) box.append(el('div', 'lb-result-cite', clip(r.cite, 160)));
  if (r.why) box.append(el('div', 'lb-result-why', r.why));
  const body = el('div', 'lb-result-body', clip(r.text, 280));
  box.append(body);
  const foot = el('div', 'lb-result-actions');
  const insert = el('button', 'lb-btn lb-btn-small', 'Insert');
  insert.type = 'button';
  insert.addEventListener('click', () => {
    insert.disabled = true;
    r.load()
      .then(insertCard)
      .catch((e: unknown) => showToast(e instanceof Error ? e.message : 'Couldn’t load that card.'))
      .finally(() => {
        insert.disabled = false;
      });
  });
  const more = el('button', 'lb-link-btn', 'Full text');
  more.type = 'button';
  more.addEventListener('click', () => {
    if (body.classList.contains('lb-full')) {
      body.classList.remove('lb-full');
      body.textContent = clip(r.text, 280);
      more.textContent = 'Full text';
      return;
    }
    more.textContent = 'Loading…';
    r.load()
      .then((c) => {
        body.classList.add('lb-full');
        body.textContent = c.body;
        more.textContent = 'Less';
      })
      .catch(() => {
        more.textContent = 'Full text';
      });
  });
  const meta = el('span', 'lb-result-src', r.meta);
  meta.title = r.meta;
  foot.append(insert, more, meta, el('span', `lb-source-badge lb-src-${r.source === 'Logos' ? 'logos' : 'caselist'}`, r.source));
  box.append(foot);
  return box;
}

function insertCard(card: FoundCard): void {
  const view = getView();
  if (!view) return;
  const { state } = view;
  const node = insertableCard(card);
  // After the top-level block holding the caret.
  const $from = state.selection.$from;
  const at = $from.depth >= 1 ? $from.after(1) : state.doc.content.size;
  try {
    const tr = state.tr.insert(at, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(at + 2)));
    view.dispatch(tr.scrollIntoView());
    showToast('Card inserted');
    view.focus();
  } catch {
    showToast('Couldn’t insert the card here — put the cursor between cards and try again.');
  }
}

// ─── Setup ───────────────────────────────────────────────────────────

export function setupDock(viewGetter: () => EditorView | null): void {
  getView = viewGetter;
  const syncBody = () => {
    document.body.classList.toggle('lb-page-view', settings.get('pageView'));
    // Home greets by name ("Good evening, Arjun").
    const homeGreet = document.querySelector('.pmd-home-tagline');
    if (homeGreet) homeGreet.textContent = homeGreeting();
  };
  syncBody();
  settings.subscribe(syncBody);
  // Light / Dark toggle: flips the effective theme (a "system" setting
  // becomes an explicit choice) and labels itself with the other mode.
  const themeBtn = document.getElementById('lb-theme-btn');
  const isDark = () => document.documentElement.dataset['theme'] === 'dark';
  const syncThemeBtn = () => {
    if (!themeBtn) return;
    themeBtn.textContent = isDark() ? '☀︎' : '☾';
    themeBtn.setAttribute('aria-label', isDark() ? 'Light mode' : 'Dark mode');
  };
  themeBtn?.addEventListener('mousedown', (e) => e.preventDefault());
  themeBtn?.addEventListener('click', () => {
    settings.set('theme', isDark() ? 'light' : 'dark');
    requestAnimationFrame(syncThemeBtn);
  });
  new MutationObserver(syncThemeBtn).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  syncThemeBtn();
}

/** The commands. */
export function openEvidenceSearch(): void {
  if (dockOpen()) {
    closeDock();
    return;
  }
  const view = getView();
  const sel = view?.state.selection;
  if (view && sel && !sel.empty) setQuery(view.state.doc.textBetween(sel.from, sel.to, ' ').slice(0, 300));
  openDock();
}
