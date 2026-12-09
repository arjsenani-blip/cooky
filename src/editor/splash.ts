/**
 * Web startup intro: a card gets cut (margin rule, lines, highlighter,
 * underline), folds into the mark, and the name lands. The desktop app
 * plays a full-screen version instead (public/intro.html, main.ts).
 *
 * The intro is part of index.html and a head script decides, before the
 * first paint, whether it plays (html.lb-booting): the launch window on
 * desktop, every load on the web, never when Settings → Startup animation
 * is off or in the phone layout. Its CSS runs on the compositor, so it
 * animates from the first frame while this bundle is still loading. This
 * module only times the reveal against that start
 * (window.__lbIntroT0) and cleans up. Any key or click skips it.
 */


const REVEAL_AT_MS = 4300;
const REVEAL_MS = 900;
const REDUCED_MS = 900;

// ─── Play ────────────────────────────────────────────────────────────

/** Run the intro the page started (if it did). Resolves once it's gone. */
export async function playStartupSplash(): Promise<void> {
  const root = document.documentElement;
  const overlay = document.getElementById('lb-intro');
  if (!overlay) return;
  if (!root.classList.contains('lb-booting')) {
    overlay.remove();
    return;
  }
  const t0 = (window as unknown as { __lbIntroT0?: number }).__lbIntroT0 ?? performance.now();
  const elapsedMs = () => performance.now() - t0;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  let done = false;
  await new Promise<void>((resolve) => {
    const finish = () => {
      if (done) return;
      done = true;
      window.removeEventListener('keydown', finish, true);
      overlay.classList.add('lb-intro-out');
      setTimeout(() => {
        overlay.remove();
        root.classList.remove('lb-booting');
        resolve();
      }, reduced ? 250 : REVEAL_MS);
    };
    overlay.addEventListener('pointerdown', finish);
    window.addEventListener('keydown', finish, true);
    setTimeout(finish, Math.max(0, (reduced ? REDUCED_MS : REVEAL_AT_MS) - elapsedMs()));
  });
}
