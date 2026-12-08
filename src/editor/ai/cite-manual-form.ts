/**
 * "Fill in the cite" form for Create PF Cite: shown when the reader
 * couldn't get the page, or got it without an author, date, title or
 * credentials. Every field starts with what was found, so the user only
 * types what's missing. Rides the shared modal helpers in text-prompt.ts.
 */

import { pushOverlay, popOverlay } from '../overlay-stack.js';
import { isBackdropClick } from '../backdrop-click.js';
import { armDialogFocus, captureFocusForDialog, installModalKeys } from '../text-prompt.js';
import type { PageMeta } from './pf-cite.js';

export interface ManualCite {
  meta: PageMeta;
  quals: string[];
}

/** Authors typed as "Jane Smith, John Doe" or "Jane Smith and John Doe". */
export function parseAuthorsField(raw: string): string[] {
  return raw
    .split(/\s*(?:,|;|\band\b|&)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** One credential per line, lined up with the authors; extra lines dropped. */
export function parseQualsField(raw: string, authorCount: number): string[] {
  const lines = raw.split('\n').map((s) => s.trim());
  return Array.from({ length: authorCount }, (_, i) => lines[i] ?? '');
}

export function promptManualCite(meta: PageMeta, quals: readonly string[], reason: string): Promise<ManualCite | null> {
  return new Promise((resolve) => {
    const restoreFocus = captureFocusForDialog();
    const overlayToken = pushOverlay();
    const overlay = document.createElement('div');
    overlay.className = 'pmd-route-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'pmd-route-dialog pmd-text-prompt-dialog pmd-cite-form';

    const header = document.createElement('div');
    header.className = 'pmd-route-header';
    header.textContent = 'Fill in the cite';
    dialog.appendChild(header);
    const detail = document.createElement('div');
    detail.className = 'pmd-text-prompt-detail';
    detail.textContent = reason;
    dialog.appendChild(detail);

    const field = (label: string, value: string, opts: { placeholder?: string; multiline?: boolean } = {}) => {
      const wrap = document.createElement('label');
      wrap.className = 'pmd-cite-form-field';
      const span = document.createElement('span');
      span.textContent = label;
      const input = opts.multiline ? document.createElement('textarea') : document.createElement('input');
      if (input instanceof HTMLInputElement) input.type = 'text';
      else input.rows = 2;
      input.className = 'pmd-text-prompt-input';
      input.value = value;
      input.placeholder = opts.placeholder ?? '';
      input.autocomplete = 'off';
      input.spellcheck = false;
      wrap.append(span, input);
      dialog.appendChild(wrap);
      return input;
    };

    const authors = field('Author(s)', meta.authors.join(', '), { placeholder: 'Jane Smith, John Doe' });
    const qualsIn = field('Qualifications (one line per author)', quals.join('\n'), {
      placeholder: 'Senior Fellow at Brookings',
      multiline: true,
    });
    const title = field('Title', meta.title);
    const publication = field('Publication', meta.publication);
    const date = field('Date published', meta.published, { placeholder: 'March 14, 2024' });
    const link = field('Link', meta.url);

    let settled = false;
    let removeKeys = (): void => {};
    const finish = (value: ManualCite | null): void => {
      if (settled) return;
      settled = true;
      popOverlay(overlayToken);
      overlay.remove();
      removeKeys();
      restoreFocus();
      resolve(value);
    };
    const submit = (): void => {
      const names = parseAuthorsField(authors.value);
      finish({
        meta: {
          ...meta,
          authors: names,
          title: title.value.trim(),
          publication: publication.value.trim(),
          published: date.value.trim(),
          url: link.value.trim() || meta.url,
        },
        quals: parseQualsField(qualsIn.value, names.length),
      });
    };

    const buttons = document.createElement('div');
    buttons.className = 'pmd-text-prompt-buttons';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'pmd-route-cancel';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => finish(null));
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'pmd-text-prompt-ok';
    okBtn.textContent = 'Insert cite';
    okBtn.addEventListener('click', submit);
    buttons.append(cancelBtn, okBtn);
    dialog.appendChild(buttons);

    overlay.appendChild(dialog);
    overlay.addEventListener('click', (e) => {
      if (isBackdropClick(e, overlay)) finish(null);
    });
    removeKeys = installModalKeys(dialog, overlayToken, (e) => {
      if (e.key === 'Escape') {
        finish(null);
        return true;
      }
      // Enter submits; in the qualifications box it's a new line unless Cmd/Ctrl is held.
      if (e.key === 'Enter' && (e.target !== qualsIn || e.metaKey || e.ctrlKey)) {
        submit();
        return true;
      }
      return false;
    });

    document.body.appendChild(overlay);
    armDialogFocus(dialog, 'dialog', 'Fill in the cite');
    // Start in the first empty field — that's what the reader missed.
    const firstEmpty = [authors, qualsIn, title, date, publication].find((el) => !el.value.trim()) ?? authors;
    setTimeout(() => firstEmpty.focus(), 0);
  });
}
