/**
 * Margin's save dialog. Promise-based: resolves with the chosen name,
 * format, folder and export options, or `null` on cancel.
 *
 * Asks: Name, Format (.docx / .cmir), Save to (a folder, desktop only),
 * and, in Save As mode, what to include (Everything / Send doc /
 * Read doc / Marked cards / Custom). The caller writes straight into the
 * chosen folder, so there is no second OS dialog. In `new` mode (a doc
 * being created or saved for the first time) the include choice is
 * hidden: a new file is always the whole document.
 */

import { settings } from './settings.js';
import type { NumberingExportMode } from './numbering-bake.js';
import { pushOverlay, popOverlay } from './overlay-stack.js';
import { installModalKeys, captureFocusForDialog } from './text-prompt.js';
import { isBackdropClick } from './backdrop-click.js';

export type SaveAsFormat = 'cmir' | 'docx';

export interface SaveAsResult {
  filename: string;
  format: SaveAsFormat;
  /** Folder to write into; null when the dialog had no folder row (web). */
  folder: string | null;
  includeComments: boolean;
  includeAnalytics: boolean;
  includeUndertags: boolean;
  /** Save only what read mode shows. Excludes the include-* options. */
  readMode: boolean;
  /** Bake private notes into the file as real comments (opt-in). */
  includeNotes: boolean;
  /** Bake AI threads into the file as real comments (opt-in). */
  includeAiThreads: boolean;
  /** Keep only cards with a reading marker, flat. */
  markedCardsOnly: boolean;
  numbering: NumberingExportMode;
}

export interface OpenSaveAsOptions {
  /** Initial name (with or without extension). */
  initialFilename: string;
  defaultFormat: SaveAsFormat;
  /** `new`: creating / first save, whole document only. Default `saveAs`. */
  mode?: 'new' | 'saveAs';
  title?: string;
  /** Folder to start in; null/omitted hides the folder row (web). */
  folder?: string | null;
  /** Opens the OS folder picker; resolves null on cancel. */
  pickFolder?: (current: string) => Promise<string | null>;
  /** Shown in red under the folder row (e.g. why the last write failed). */
  error?: string;
}

type Include = Omit<SaveAsResult, 'filename' | 'format' | 'folder'>;

const EVERYTHING: Include = {
  includeComments: true,
  includeAnalytics: true,
  includeUndertags: true,
  readMode: false,
  includeNotes: false,
  includeAiThreads: false,
  markedCardsOnly: false,
  numbering: 'keep',
};

interface Preset {
  id: string;
  label: string;
  blurb: string;
  opts: () => Include;
  prefix: () => string;
}

const PRESETS: Preset[] = [
  { id: 'all', label: 'Everything', blurb: 'The whole document, as it is.', opts: () => EVERYTHING, prefix: () => '' },
  {
    id: 'send',
    label: 'Send doc',
    blurb: 'Drops analytics, undertags and comments.',
    opts: () => ({ ...EVERYTHING, includeComments: false, includeAnalytics: false, includeUndertags: false, numbering: settings.get('sendDocNumbering') }),
    prefix: () => settings.get('sendDocPrefix'),
  },
  {
    id: 'read',
    label: 'Read doc',
    blurb: 'Only what read mode shows.',
    opts: () => ({ ...EVERYTHING, includeComments: false, includeAnalytics: false, includeUndertags: false, readMode: true }),
    prefix: () => settings.get('readDocPrefix'),
  },
  {
    id: 'marked',
    label: 'Marked cards',
    blurb: 'Only the cards you marked.',
    opts: () => ({ ...EVERYTHING, includeComments: false, includeAnalytics: false, markedCardsOnly: true, numbering: settings.get('markedDocNumbering') }),
    prefix: () => settings.get('markedDocPrefix'),
  },
  { id: 'custom', label: 'Custom', blurb: 'Pick exactly what to keep.', opts: () => EVERYTHING, prefix: () => '' },
];

const FORMATS: { id: SaveAsFormat; label: string; blurb: string }[] = [
  { id: 'docx', label: 'Word (.docx)', blurb: 'Opens in Word and Verbatim. Best for sharing.' },
  { id: 'cmir', label: 'Margin (.cmir)', blurb: 'Lossless, and the only format with autosave.' },
];

export function openSaveAs(opts: OpenSaveAsOptions): Promise<SaveAsResult | null> {
  return new Promise((resolve) => buildDialog(opts, resolve));
}

/** ~/Documents/Margin style display of an absolute folder. */
export function prettyFolder(folder: string): string {
  const home = folder.match(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/);
  return home ? `~${folder.slice(home[1]!.length)}` : folder;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function buildDialog(opts: OpenSaveAsOptions, settle: (r: SaveAsResult | null) => void): void {
  const mode = opts.mode ?? 'saveAs';
  let format: SaveAsFormat = opts.defaultFormat;
  let folder = opts.folder ?? null;
  let preset = PRESETS[0]!;
  let settled = false;

  const overlayToken = pushOverlay();
  const restoreFocus = captureFocusForDialog();
  const overlay = el('div', 'mg-save-overlay');
  const dialog = el('form', 'mg-save');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'mg-save-title');
  overlay.append(dialog);

  const finish = (r: SaveAsResult | null): void => {
    if (settled) return;
    settled = true;
    removeKeys();
    popOverlay(overlayToken);
    overlay.remove();
    restoreFocus();
    settle(r);
  };
  const removeKeys = installModalKeys(dialog, overlayToken, (e) => {
    if (e.key !== 'Escape') return false;
    finish(null);
    return true;
  });
  overlay.addEventListener('click', (e) => {
    if (isBackdropClick(e, overlay)) finish(null);
  });

  dialog.append(el('h2', 'mg-save-title', opts.title ?? (mode === 'new' ? 'New file' : 'Save As')));
  dialog.querySelector('h2')!.id = 'mg-save-title';

  // Name
  const nameRow = el('label', 'mg-save-row');
  nameRow.append(el('span', 'mg-save-label', 'Name'));
  const nameWrap = el('div', 'mg-save-name');
  const nameInput = el('input', 'mg-save-input');
  nameInput.type = 'text';
  nameInput.required = true;
  nameInput.placeholder = 'e.g. 1AC Data Centers…';
  nameInput.value = opts.initialFilename.replace(/\.(cmir|docx)$/i, '');
  nameInput.setAttribute('autocomplete', 'off');
  const ext = el('span', 'mg-save-ext');
  nameWrap.append(nameInput, ext);
  nameRow.append(nameWrap);
  dialog.append(nameRow);

  // Format
  const fmtRow = el('div', 'mg-save-row');
  fmtRow.append(el('span', 'mg-save-label', 'Format'));
  const seg = el('div', 'mg-save-seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', 'Format');
  const fmtBlurb = el('p', 'mg-save-hint');
  const fmtButtons = FORMATS.map((f) => {
    const b = el('button', 'mg-save-seg-btn', f.label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.addEventListener('click', () => {
      format = f.id;
      syncFormat();
    });
    seg.append(b);
    return b;
  });
  const syncFormat = (): void => {
    FORMATS.forEach((f, i) => fmtButtons[i]!.setAttribute('aria-checked', String(f.id === format)));
    fmtBlurb.textContent = FORMATS.find((f) => f.id === format)!.blurb;
    ext.textContent = `.${format}`;
  };
  fmtRow.append(seg, fmtBlurb);
  dialog.append(fmtRow);

  // Folder
  const errorLine = el('p', 'mg-save-error', opts.error ?? '');
  errorLine.hidden = !opts.error;
  if (folder != null) {
    const folderRow = el('div', 'mg-save-row');
    folderRow.append(el('span', 'mg-save-label', 'Save to'));
    const folderWrap = el('div', 'mg-save-folder');
    const path = el('span', 'mg-save-path');
    const syncFolder = (): void => {
      // <bdi> keeps the path left-to-right inside the rtl box, so the ellipsis eats the start, not the last folder.
      const bdi = document.createElement('bdi');
      bdi.textContent = prettyFolder(folder!);
      path.replaceChildren(bdi);
      path.title = folder!;
    };
    syncFolder();
    const change = el('button', 'mg-save-btn', 'Change…');
    change.type = 'button';
    change.disabled = !opts.pickFolder;
    change.addEventListener('click', async () => {
      const picked = await opts.pickFolder?.(folder!);
      if (picked) {
        folder = picked;
        syncFolder();
        errorLine.hidden = true;
      }
      nameInput.focus();
    });
    folderWrap.append(path, change);
    folderRow.append(folderWrap);
    dialog.append(folderRow);
  }
  dialog.append(errorLine);

  // Include (Save As only)
  const boxes: Record<string, HTMLInputElement> = {};
  if (mode === 'saveAs') {
    const incRow = el('div', 'mg-save-row');
    incRow.append(el('span', 'mg-save-label', 'Include'));
    const select = el('select', 'mg-save-input');
    select.setAttribute('aria-label', 'What to include');
    for (const p of PRESETS) {
      const o = el('option', undefined, p.label);
      o.value = p.id;
      select.append(o);
    }
    const incBlurb = el('p', 'mg-save-hint', preset.blurb);
    const custom = el('div', 'mg-save-custom');
    custom.hidden = true;
    const box = (key: string, label: string, on: boolean): void => {
      const l = el('label', 'mg-save-check');
      const b = el('input');
      b.type = 'checkbox';
      b.checked = on;
      boxes[key] = b;
      l.append(b, el('span', undefined, label));
      custom.append(l);
    };
    box('comments', 'Comments', true);
    box('analytics', 'Analytics', true);
    box('undertags', 'Undertags', true);
    box('freeze', 'Freeze card numbers as text', false);
    box('remove', 'Remove card numbers', false);
    box('notes', 'Private notes (as comments)', false);
    box('ai', 'AI comments (as comments)', false);
    boxes.freeze!.addEventListener('change', () => { if (boxes.freeze!.checked) boxes.remove!.checked = false; });
    boxes.remove!.addEventListener('change', () => { if (boxes.remove!.checked) boxes.freeze!.checked = false; });
    select.addEventListener('change', () => {
      preset = PRESETS.find((p) => p.id === select.value)!;
      incBlurb.textContent = preset.blurb;
      custom.hidden = preset.id !== 'custom';
    });
    incRow.append(select, incBlurb, custom);
    dialog.append(incRow);
  }

  // Footer
  const footer = el('div', 'mg-save-footer');
  const cancel = el('button', 'mg-save-btn', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', () => finish(null));
  const save = el('button', 'mg-save-btn mg-save-primary', mode === 'new' ? 'Create' : 'Save');
  save.type = 'submit';
  footer.append(cancel, save);
  dialog.append(footer);

  dialog.addEventListener('submit', (e) => {
    e.preventDefault();
    const stem = nameInput.value.trim().replace(/\.(cmir|docx)$/i, '').trim();
    if (!stem) {
      nameInput.focus();
      return;
    }
    const include: Include =
      preset.id === 'custom'
        ? {
            includeComments: boxes.comments!.checked,
            includeAnalytics: boxes.analytics!.checked,
            includeUndertags: boxes.undertags!.checked,
            readMode: false,
            includeNotes: boxes.notes!.checked,
            includeAiThreads: boxes.ai!.checked,
            markedCardsOnly: false,
            numbering: boxes.freeze!.checked ? 'freeze' : boxes.remove!.checked ? 'remove' : 'keep',
          }
        : preset.opts();
    const prefix = settings.get('prefixPresetSaveFilenames') ? preset.prefix() : '';
    finish({ filename: `${prefix}${stem}.${format}`, format, folder, ...include });
  });

  syncFormat();
  document.body.append(overlay);
  requestAnimationFrame(() => {
    nameInput.focus();
    nameInput.select();
  });
}
