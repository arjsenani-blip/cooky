/**
 * Startup intro, after Arc's: the window dims, a fluid gradient orb
 * grows from a point with a spring, the name staggers in letter by
 * letter, then the orb opens outward to reveal the app. Sound: a tonal
 * air swell as the mark grows into a deep boom and shimmering pad chord as the
 * name lands (public/startup.ogg).
 *
 * The intro is part of index.html and a head script decides, before the
 * first paint, whether it plays (html.lb-booting): the launch window on
 * desktop, every load on the web, never when Settings → Startup animation
 * is off or in the phone layout. Its CSS runs on the compositor, so it
 * animates from the first frame while this bundle is still loading. This
 * module only times the sound and the reveal against that start
 * (window.__lbIntroT0) and cleans up. Any key or click skips it.
 */

import { settings } from './settings.js';

const REVEAL_AT_MS = 2050;
const REVEAL_MS = 650;
const REDUCED_MS = 900;

// ─── Sound ───────────────────────────────────────────────────────────

/** Play the intro's sound (public/startup.ogg: an air swell as the mark
 *  grows, the boom and chord as the name lands at ~0.75 s), `elapsed`
 *  seconds into the intro, so it stays in sync with the visuals. */
function playIntroSound(elapsed: number): void {
  // Past the name landing, the moment is gone: stay quiet.
  if (elapsed > 0.7) return;
  const audio = new Audio('startup.ogg');
  audio.currentTime = elapsed;
  void audio.play().catch(() => {});
}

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
    // Sound last, and never able to stop the reveal: the handlers above
    // are already in place whatever it does.
    if (settings.get('startupSound') && !reduced) {
      try {
        playIntroSound(elapsedMs() / 1000);
      } catch (e) {
        console.warn('[cardmirror] intro sound skipped:', e);
      }
    }
  });
}
