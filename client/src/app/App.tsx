import { useState } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Menu } from 'lucide-react';
import { Sidebar } from '@/components/layout/Sidebar';
import { UnlockKeys } from '@/components/settings/UnlockKeys';
import { DateProvider } from '@/contexts/DateContext';
import { Button } from '@/components/ui/button';
import { AppRouter } from './Router';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export default function App() {
  const [navOpen, setNavOpen] = useState(false);

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <DateProvider>
          <div className="min-h-screen bg-background text-foreground">
            <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
              <div className="absolute inset-x-0 top-0 h-[32rem] bg-[radial-gradient(circle_at_top_left,_rgba(32,90,89,0.16),_transparent_42%),radial-gradient(circle_at_top_right,_rgba(196,124,73,0.14),_transparent_34%),linear-gradient(180deg,_rgba(255,252,246,0.96)_0%,_rgba(248,243,235,0.82)_48%,_rgba(245,240,233,0.94)_100%)]" />
              <div className="absolute left-[12%] top-40 h-64 w-64 rounded-full bg-[rgba(188,141,88,0.10)] blur-3xl" />
              <div className="absolute right-[8%] top-24 h-72 w-72 rounded-full bg-[rgba(67,110,108,0.13)] blur-3xl" />
            </div>

            <Sidebar isOpen={navOpen} onClose={() => setNavOpen(false)} />

            <div className="relative min-h-screen lg:pl-[18rem]">
              <div className="sticky top-0 z-20 border-b border-white/60 bg-[rgba(250,247,241,0.84)] backdrop-blur-xl lg:hidden">
                <div className="flex items-center justify-between px-4 py-3">
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() => setNavOpen(true)}
                    aria-label="Open navigation"
                    className="border-white/70 bg-white/80 shadow-sm"
                  >
                    <Menu className="size-4" />
                  </Button>

                  <div className="text-right">
                    <p className="text-[10px] font-semibold uppercase tracking-[0.28em] text-stone-500">
                      Local finance cockpit
                    </p>
                    <p className="font-[var(--font-display)] text-lg text-stone-900">
                      Budget
                    </p>
                  </div>
                </div>
              </div>

              <main className="min-h-screen">
                <UnlockKeys />
                <AppRouter />
              </main>
            </div>
          </div>
        </DateProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
