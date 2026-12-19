'use client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { BASE } from '@/lib/base';
import { touchDevice } from '@/lib/device';
import { useSettings } from '@/lib/settings';
import { selectLibrary } from '@/lib/db';
import { startSync, supabase } from '@/lib/sync';
import { CommandK } from './CommandK';
import { Header } from './Header';
import { TabBar } from './TabBar';

export function Chrome({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let stopped = false;
    let unsubscribe = (): void => {};
    void supabase().then(async (sb) => {
      if (stopped) return;
      if (sb) {
        const { data, error } = await sb.auth.getSession();
        if (stopped) return;
        if (error) throw error;
        const user = data.session?.user ?? null;
        const { data: listener } = sb.auth.onAuthStateChange((_, session) => {
          if (!stopped && session?.user.id !== user?.id) window.location.reload();
        });
        unsubscribe = () => listener.subscription.unsubscribe();
        await selectLibrary(user);
      }
      else await selectLibrary(null);
      if (!stopped) setReady(true);
    }).catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; unsubscribe(); };
  }, []);
  if (failed) return <button onClick={() => window.location.reload()}>Не удалось открыть библиотеку. Повторить</button>;
  return ready ? <LibraryChrome>{children}</LibraryChrome> : null;
}

function LibraryChrome({ children }: { children: React.ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 60_000 } } }));
  const pathname = usePathname();
  const accent = useSettings((s) => s.accent);
  const bare = pathname.startsWith('/reader');

  useEffect(() => {
    document.documentElement.style.setProperty('--accent', accent);
  }, [accent]);

  useEffect(() => {
    let stopped = false;
    let stop = (): void => {};
    void touchDevice().finally(() => { if (!stopped) stop = startSync(); });
    const beat = window.setInterval(() => void touchDevice(), 60_000);

    if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
      void navigator.serviceWorker.register(`${BASE}/sw.js`);
    }
    return () => {
      window.clearInterval(beat);
      stopped = true;
      stop();
    };
  }, []);

  return (
    <QueryClientProvider client={client}>
      <a href="#main" className="skip pill pill-accent">
        К содержимому
      </a>
      {!bare && <Header />}
      <main id="main" tabIndex={-1} style={{ outline: 'none' }}>
        {children}
      </main>
      {!bare && <TabBar />}
      <CommandK />
    </QueryClientProvider>
  );
}
