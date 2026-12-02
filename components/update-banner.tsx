'use client';

import { useEffect, useState } from 'react';

// The build this tab is running (baked in at build time).
const MY_BUILD = process.env.NEXT_PUBLIC_BUILD_ID ?? 'dev';
const CHECK_EVERY_MS = 60_000;

// Shows a bar at the top when a newer version of the POS is live, so a tab
// that has been open all day (e.g. the main counter computer) gets updated.
// It never reloads by itself, so an order being typed is never lost.
export default function UpdateBanner() {
  const [newBuild, setNewBuild] = useState(false);

  useEffect(() => {
    if (MY_BUILD === 'dev') return;
    let stopped = false;

    async function check() {
      if (stopped || document.visibilityState !== 'visible') return;
      try {
        const res = await fetch('/api/version', { cache: 'no-store' });
        if (!res.ok) return;
        const { build } = (await res.json()) as { build?: string };
        if (!stopped && build && build !== 'dev' && build !== MY_BUILD) {
          setNewBuild(true);
        }
      } catch {
        // Offline or network blip: try again next time.
      }
    }

    check();
    const timer = setInterval(check, CHECK_EVERY_MS);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
    };
  }, []);

  if (!newBuild) return null;

  return (
    <button
      type="button"
      onClick={() => window.location.reload()}
      className="sticky top-0 z-[100] w-full bg-amber-500 px-4 py-2 text-center text-sm font-semibold text-white shadow hover:bg-amber-600"
    >
      有新版本 New version available — 点这里刷新 Tap to refresh
    </button>
  );
}
