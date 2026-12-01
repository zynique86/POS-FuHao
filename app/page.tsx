import { createClient } from '@/lib/supabase-server';
import { FALLBACK_SETTINGS } from '@/lib/settings';
import POSTerminal from '@/components/pos-terminal';
import type { MenuItem, ShopSettings } from '@/lib/types';

// Force fresh SSR on every request so newly-added items and freshly-uploaded
// photos show up without waiting for a Vercel rebuild or a cache purge.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export default async function Home() {
  const supabase = await createClient();

  const [{ data: items, error }, { data: settingsRow }] = await Promise.all([
    supabase
      .from('menu_items')
      .select('*')
      .order('category')
      .order('id'),
    supabase
      .from('shop_settings')
      .select('*')
      .eq('id', 1)
      .single(),
  ]);

  if (error) {
    return (
      <main className="min-h-screen p-6 bg-amber-50">
        <h1 className="text-2xl font-bold text-red-800">Supabase error</h1>
        <pre className="mt-4 p-4 bg-white rounded border border-red-200 text-sm text-red-700 whitespace-pre-wrap">
          {error.message}
        </pre>
        <p className="mt-4 text-sm text-stone-600">
          If you just created the project, run{' '}
          <code className="bg-white px-1 rounded">migrations/001_polish.sql</code>{' '}
          in the Supabase SQL editor.
        </p>
      </main>
    );
  }

  return (
    <POSTerminal
      items={(items ?? []) as MenuItem[]}
      settings={(settingsRow as ShopSettings) ?? FALLBACK_SETTINGS}
    />
  );
}
