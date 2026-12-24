import { useMemo, useState } from 'react';
import { RefreshCw, Search, AlertTriangle } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { usePortfolioOverview } from '@/hooks/useNetWorth';
import { useSyncAllWallets } from '@/hooks/useCrypto';
import { formatCurrency, formatNumber } from '@/utils/formatCurrency';
import { cn } from '@/utils/cn';
import type { PortfolioAssetClass, PortfolioItem } from '@/api/networth';

const CLASS_META: Record<PortfolioAssetClass, { label: string; color: string }> = {
  cash: { label: 'Cash', color: '#456f6c' },
  stocks: { label: 'Stocks & ETFs', color: '#2f6b4f' },
  crypto: { label: 'Crypto', color: '#c78f5a' },
  pension: { label: 'Pension (3a)', color: '#6b7fa8' },
  property: { label: 'Property', color: '#8a7560' },
  liabilities: { label: 'Liabilities', color: '#b4534b' },
};

const ASSET_CLASSES: PortfolioAssetClass[] = ['cash', 'stocks', 'crypto', 'pension', 'property'];
const SECTION_ORDER: PortfolioAssetClass[] = [...ASSET_CLASSES, 'liabilities'];
const DUST_CHF = 10;
const STALE_DAYS = 30;

function daysSince(date: string | null): number | null {
  if (!date) return null;
  return Math.floor((Date.now() - new Date(`${date}T00:00:00`).getTime()) / 86_400_000);
}

function formatQuantity(q: number): string {
  const abs = Math.abs(q);
  return formatNumber(q, abs >= 1000 ? 0 : abs >= 1 ? 2 : 6);
}

function MetricCard({ label, value, sub, tone = 'neutral' }: {
  label: string;
  value: string;
  sub?: string;
  tone?: 'neutral' | 'green' | 'red';
}) {
  return (
    <Card>
      <CardContent className="px-5 py-5">
        <p className="mb-1 text-xs font-medium uppercase tracking-wider text-stone-400">{label}</p>
        <p className={cn(
          'text-2xl font-semibold tabular-nums',
          tone === 'green' ? 'text-emerald-700' : tone === 'red' ? 'text-rose-700' : 'text-stone-900',
        )}>
          {value}
        </p>
        {sub && <p className="mt-1 text-[11px] text-stone-400">{sub}</p>}
      </CardContent>
    </Card>
  );
}

function AllocationBar({ byClass, totalAssets }: { byClass: Record<PortfolioAssetClass, number>; totalAssets: number }) {
  const parts = ASSET_CLASSES
    .map((c) => ({ c, value: Math.max(0, byClass[c]) }))
    .filter((p) => p.value > 0);

  return (
    <Card>
      <CardContent className="px-5 py-5">
        <p className="mb-3 text-xs font-medium uppercase tracking-wider text-stone-400">Allocation of assets</p>
        <div className="flex h-3 w-full gap-0.5 overflow-hidden rounded-full bg-stone-100">
          {parts.map(({ c, value }) => (
            <div
              key={c}
              style={{ width: `${(value / totalAssets) * 100}%`, backgroundColor: CLASS_META[c].color }}
              title={`${CLASS_META[c].label}: ${formatCurrency(value)}`}
            />
          ))}
        </div>
        <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-5">
          {parts.map(({ c, value }) => (
            <div key={c} className="flex items-start gap-2">
              <span className="mt-1 size-2.5 shrink-0 rounded-full" style={{ backgroundColor: CLASS_META[c].color }} />
              <div>
                <p className="text-xs text-stone-500">{CLASS_META[c].label}</p>
                <p className="text-sm font-semibold tabular-nums text-stone-900">{formatCurrency(value)}</p>
                <p className="text-[11px] tabular-nums text-stone-400">{((value / totalAssets) * 100).toFixed(1)}%</p>
              </div>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function AsOf({ date }: { date: string | null }) {
  const age = daysSince(date);
  if (!date) return <span className="text-stone-300">—</span>;
  const stale = age !== null && age > STALE_DAYS;
  return (
    <span className={cn('whitespace-nowrap', stale ? 'text-amber-600' : 'text-stone-400')} title={stale ? `${age} days old` : undefined}>
      {date}
    </span>
  );
}

function ClassSection({ assetClass, items, subtotal, totalAssets, hideDust }: {
  assetClass: PortfolioAssetClass;
  items: PortfolioItem[];
  subtotal: number;
  totalAssets: number;
  hideDust: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const meta = CLASS_META[assetClass];
  const isDust = (i: PortfolioItem) => Math.abs(i.valueChf) < DUST_CHF && !i.note;
  const dust = items.filter(isDust);
  const visible = hideDust && !showAll ? items.filter((i) => !isDust(i)) : items;
  const isLiability = assetClass === 'liabilities';

  return (
    <Card>
      <CardContent className="px-0 py-0">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-stone-100 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="size-2.5 rounded-full" style={{ backgroundColor: meta.color }} />
            <h2 className="text-base font-semibold text-stone-900">{meta.label}</h2>
            <span className="text-xs text-stone-400">{items.length} {items.length === 1 ? 'item' : 'items'}</span>
          </div>
          <div className="text-right">
            <span className={cn('text-lg font-semibold tabular-nums', isLiability ? 'text-rose-700' : 'text-stone-900')}>
              {formatCurrency(subtotal)}
            </span>
            {!isLiability && totalAssets > 0 && (
              <span className="ml-2 text-xs tabular-nums text-stone-400">{((subtotal / totalAssets) * 100).toFixed(1)}% of assets</span>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-stone-400">
                <th className="px-5 py-2.5 font-medium">Name</th>
                <th className="px-3 py-2.5 font-medium">Held at</th>
                <th className="px-3 py-2.5 text-right font-medium">Quantity</th>
                <th className="px-3 py-2.5 text-right font-medium">Price</th>
                <th className="px-3 py-2.5 text-right font-medium">Value (CHF)</th>
                <th className="px-3 py-2.5 text-right font-medium">Weight</th>
                <th className="px-5 py-2.5 text-right font-medium">As of</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((item) => (
                <tr key={item.id} className="border-t border-stone-100 hover:bg-stone-50/60">
                  <td className="px-5 py-2.5">
                    <div className="font-medium text-stone-900">{item.name}</div>
                    {item.detail && <div className="text-xs text-stone-400">{item.detail}</div>}
                    {item.note && (
                      <div className="mt-0.5 flex items-center gap-1 text-xs text-amber-600">
                        <AlertTriangle size={11} /> {item.note}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-stone-600">{item.source}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-stone-600">
                    {item.quantity != null ? formatQuantity(item.quantity) : '—'}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-stone-600">
                    {item.price != null ? formatCurrency(item.price, item.currency) : '—'}
                  </td>
                  <td className={cn('px-3 py-2.5 text-right font-medium tabular-nums', item.valueChf < 0 ? 'text-rose-700' : 'text-stone-900')}>
                    {item.unpriced ? <span className="text-amber-600">Unpriced</span> : formatCurrency(item.valueChf)}
                    {item.currency !== 'CHF' && item.valueOriginal != null && (
                      <div className="text-[11px] font-normal text-stone-400">{formatCurrency(item.valueOriginal, item.currency)}</div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-stone-400">
                    {!isLiability && !item.unpriced && totalAssets > 0 ? `${((item.valueChf / totalAssets) * 100).toFixed(1)}%` : ''}
                  </td>
                  <td className="px-5 py-2.5 text-right text-xs"><AsOf date={item.asOf} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {hideDust && dust.length > 0 && (
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className="w-full border-t border-stone-100 px-5 py-2.5 text-left text-xs text-stone-500 hover:bg-stone-50"
          >
            {showAll
              ? 'Hide small positions'
              : `+ ${dust.length} small ${dust.length === 1 ? 'position' : 'positions'} under CHF ${DUST_CHF} (${formatCurrency(dust.reduce((s, i) => s + i.valueChf, 0))})`}
          </button>
        )}
      </CardContent>
    </Card>
  );
}

export default function Portfolio() {
  const { data, isLoading, isError } = usePortfolioOverview();
  const syncAll = useSyncAllWallets();
  const [query, setQuery] = useState('');
  const [hideDust, setHideDust] = useState(true);
  const [syncStatus, setSyncStatus] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null);

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    if (!q) return data.items;
    return data.items.filter((i) =>
      [i.name, i.detail, i.source].some((field) => field?.toLowerCase().includes(q)),
    );
  }, [data, query]);

  async function handleSyncCrypto() {
    try {
      const results = await syncAll.mutateAsync();
      const failed = results.filter((r) => !r.ok);
      setSyncStatus(failed.length === 0
        ? { tone: 'ok', text: `Synced ${results.length} ${results.length === 1 ? 'source' : 'sources'}` }
        : { tone: 'warn', text: `Synced ${results.length - failed.length}/${results.length} sources — ${failed.map((f) => f.label ?? `#${f.id}`).join(', ')} kept their last values. ${[...new Set(failed.map((f) => f.error))].join(' ')}` });
    } catch {
      setSyncStatus({ tone: 'warn', text: 'Crypto sync failed — last synced values kept' });
    }
  }

  const liquid = data ? data.byClass.cash + data.byClass.stocks + data.byClass.crypto : 0;

  return (
    <PageLayout
      title="Portfolio"
      description="Everything you own and owe, line by line. Joint accounts and the property count at your share."
      actions={
        <Button variant="outline" onClick={handleSyncCrypto} disabled={syncAll.isPending}>
          <RefreshCw className={cn('size-4', syncAll.isPending && 'animate-spin')} />
          {syncAll.isPending ? 'Syncing crypto…' : 'Sync crypto'}
        </Button>
      }
    >
      {isLoading && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-28 rounded-2xl" />)}
        </div>
      )}
      {isError && (
        <Card><CardContent className="p-6 text-sm text-rose-600">Could not load the portfolio.</CardContent></Card>
      )}

      {syncStatus && (
        <p className={cn('text-sm', syncStatus.tone === 'ok' ? 'text-emerald-700' : 'text-amber-700')}>{syncStatus.text}</p>
      )}

      {data && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard label="Net worth" value={formatCurrency(data.netWorth)} tone={data.netWorth >= 0 ? 'green' : 'red'} />
            <MetricCard label="Total assets" value={formatCurrency(data.totalAssets)} />
            <MetricCard label="Liabilities" value={formatCurrency(-data.totalLiabilities)} tone="red" sub="Mortgage share + cards" />
            <MetricCard label="Liquid" value={formatCurrency(liquid)} sub="Cash, stocks and crypto" />
          </div>

          <AllocationBar byClass={data.byClass} totalAssets={data.totalAssets} />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full sm:w-72">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-stone-400" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search holdings, wallets, accounts…"
                className="pl-9"
              />
            </div>
            <label className="flex items-center gap-2 text-sm text-stone-600">
              <Switch checked={hideDust} onCheckedChange={setHideDust} />
              Hide positions under CHF {DUST_CHF}
            </label>
          </div>

          {SECTION_ORDER.map((c) => {
            const items = filtered.filter((i) => i.assetClass === c);
            if (items.length === 0) return null;
            return (
              <ClassSection
                key={c}
                assetClass={c}
                items={items}
                subtotal={items.reduce((s, i) => s + i.valueChf, 0)}
                totalAssets={data.totalAssets}
                hideDust={hideDust}
              />
            );
          })}

          <p className="text-xs text-stone-400">
            Values come from the latest import or sync per source; dates older than {STALE_DAYS} days are shown in amber.
          </p>
        </>
      )}
    </PageLayout>
  );
}
