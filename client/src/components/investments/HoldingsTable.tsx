import { useState } from 'react';
import { Download } from 'lucide-react';
import { csvCell } from '@/utils/csv';
import { cn } from '@/utils/cn';
import { formatCurrency, formatNumber } from '@/utils/formatCurrency';
import { SortableHeader } from '@/components/ui/SortableHeader';
import { useSortable } from '@/hooks/useSortable';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import type { HoldingWithPrice } from '@/api/investments';
import { LivePriceBadge } from './LivePriceBadge';
import { PriceSparkline } from './PriceSparkline';
import { ISINMapperDialog } from './ISINMapperDialog';
import { toLocalIsoDate } from '@/utils/formatDate';

interface HoldingsTableProps {
  holdings: HoldingWithPrice[];
  unresolvedISINs: string[];
}

export function HoldingsTable({ holdings, unresolvedISINs }: HoldingsTableProps) {
  const [mapperState, setMapperState] = useState<{
    open: boolean;
    isin: string;
    securityName?: string;
  }>({ open: false, isin: '' });

  const { sorted, sortKey, sortDir, toggleSort } = useSortable(holdings, 'valuationChf', 'desc');

  const unresolvedSet = new Set(unresolvedISINs);

  function openMapper(isin: string, securityName?: string) {
    setMapperState({ open: true, isin, securityName });
  }

  function exportCsv() {
    const headers = [
      'Security',
      'ISIN',
      'Ticker',
      'Exchange',
      'Asset class',
      'Currency',
      'Quantity',
      'Average price',
      'Market price',
      'Live price',
      'Previous close',
      'Change percent',
      'Unrealized P&L CHF',
      'Value CHF',
      'Portfolio weight percent',
      'Snapshot date',
      'Price updated at',
    ];

    const rows = sorted.map((h) => [
      h.securityName,
      h.isin,
      h.ticker,
      h.exchange,
      h.assetClass,
      h.currency,
      h.quantity,
      h.averagePrice,
      h.marketPrice,
      h.livePrice,
      h.previousClose,
      h.changePercent,
      h.unrealizedPnl,
      h.valuationChf,
      h.portfolioPercentage,
      h.snapshotDate,
      h.priceUpdatedAt,
    ]);

    const csv = [headers, ...rows]
      .map((row) => row.map(csvCell).join(','))
      .join('\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = toLocalIsoDate();

    link.href = url;
    link.download = `investment-holdings-${stamp}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  if (holdings.length === 0) {
    return (
      <div className="rounded-xl border border-stone-200 bg-white p-8 text-center text-sm text-stone-400">
        No holdings. Upload a Yuh PDF to get started.
      </div>
    );
  }

  return (
    <>
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium text-stone-800">Holdings</h2>
          <p className="mt-0.5 text-xs text-stone-400">
            {sorted.length} position{sorted.length === 1 ? '' : 's'} in the current table view
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={exportCsv}>
          <Download data-icon="inline-start" />
          Export CSV
        </Button>
      </div>

      <div className="overflow-x-auto rounded-xl border border-stone-200 bg-white">
        <Table>
          <TableHeader>
            <TableRow className="bg-stone-50">
              <TableHead className="px-4 py-3"><SortableHeader label="Security" sortKey="securityName" activeSortKey={sortKey} direction={sortDir} onToggle={toggleSort} /></TableHead>
              <TableHead className="px-4 py-3 text-xs font-medium text-stone-500 uppercase tracking-wide">ISIN</TableHead>
              <TableHead className="px-4 py-3 text-xs font-medium text-stone-500 uppercase tracking-wide">Ticker</TableHead>
              <TableHead className="px-4 py-3"><SortableHeader label="Qty" sortKey="quantity" activeSortKey={sortKey} direction={sortDir} onToggle={toggleSort} align="right" /></TableHead>
              <TableHead className="px-4 py-3"><SortableHeader label="Avg Price" sortKey="averagePrice" activeSortKey={sortKey} direction={sortDir} onToggle={toggleSort} align="right" /></TableHead>
              <TableHead className="px-4 py-3"><SortableHeader label="Live Price" sortKey="livePrice" activeSortKey={sortKey} direction={sortDir} onToggle={toggleSort} align="right" /></TableHead>
              <TableHead className="px-4 py-3 text-xs font-medium text-stone-500 uppercase tracking-wide text-right">7d</TableHead>
              <TableHead className="px-4 py-3"><SortableHeader label="Unreal. P&L" sortKey="unrealizedPnl" activeSortKey={sortKey} direction={sortDir} onToggle={toggleSort} align="right" /></TableHead>
              <TableHead className="px-4 py-3"><SortableHeader label="Value CHF" sortKey="valuationChf" activeSortKey={sortKey} direction={sortDir} onToggle={toggleSort} align="right" /></TableHead>
              <TableHead className="px-4 py-3"><SortableHeader label="Weight" sortKey="portfolioPercentage" activeSortKey={sortKey} direction={sortDir} onToggle={toggleSort} align="right" /></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sorted.map((h) => {
              const pnlPositive = (h.unrealizedPnl ?? 0) >= 0;
              const isUnresolved = h.isin ? unresolvedSet.has(h.isin) : false;

              return (
                <TableRow key={h.id} className="hover:bg-stone-50/50">
                  {/* Security name */}
                  <TableCell className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <div>
                        <span className="font-medium text-stone-800 line-clamp-1 max-w-[180px]">
                          {h.securityName}
                        </span>
                        {h.assetClass && (
                          <span className="block text-[10px] text-stone-400">{h.assetClass}</span>
                        )}
                      </div>
                    </div>
                  </TableCell>

                  {/* ISIN + unresolved badge */}
                  <TableCell className="px-4 py-3">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-xs text-stone-500">
                        {h.isin ?? '\u2014'}
                      </span>
                      {isUnresolved && h.isin && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => openMapper(h.isin!, h.securityName)}
                          className="shrink-0 bg-amber-100 text-[10px] font-medium text-amber-700 hover:bg-amber-200"
                          title="Map ticker for this ISIN"
                        >
                          Map
                        </Button>
                      )}
                    </div>
                  </TableCell>

                  {/* Ticker */}
                  <TableCell className="px-4 py-3">
                    {h.ticker ? (
                      <span className="font-mono text-xs font-medium text-stone-700">
                        {h.ticker}
                        {h.exchange && (
                          <span className="ml-0.5 text-stone-400">.{h.exchange}</span>
                        )}
                      </span>
                    ) : (
                      <span className="text-xs text-stone-300 italic">&mdash;</span>
                    )}
                  </TableCell>

                  {/* Quantity */}
                  <TableCell className="px-4 py-3 text-right font-mono text-xs text-stone-600">
                    {h.quantity !== null ? formatNumber(h.quantity, h.quantity < 10 ? 4 : 2) : '\u2014'}
                  </TableCell>

                  {/* Avg price */}
                  <TableCell className="px-4 py-3 text-right font-mono text-xs text-stone-500">
                    {h.averagePrice !== null
                      ? formatCurrency(h.averagePrice, h.currency)
                      : '\u2014'}
                  </TableCell>

                  {/* Live price */}
                  <TableCell className="px-4 py-3 text-right">
                    <LivePriceBadge
                      price={h.livePrice}
                      changePercent={h.changePercent}
                      currency={h.currency}
                      priceUpdatedAt={h.priceUpdatedAt}
                    />
                  </TableCell>

                  {/* 7d sparkline */}
                  <TableCell className="px-4 py-3 text-right">
                    <div className="flex justify-end">
                      <PriceSparkline ticker={h.ticker} days={7} />
                    </div>
                  </TableCell>

                  {/* Unrealized P&L */}
                  <TableCell className="px-4 py-3 text-right">
                    {h.unrealizedPnl !== null ? (
                      <span
                        className={cn(
                          'text-xs font-medium tabular-nums',
                          pnlPositive ? 'text-emerald-600' : 'text-red-500',
                        )}
                      >
                        {pnlPositive ? '+' : ''}
                        {formatCurrency(h.unrealizedPnl, 'CHF')}
                      </span>
                    ) : (
                      <span className="text-xs text-stone-300">&mdash;</span>
                    )}
                  </TableCell>

                  {/* Value CHF */}
                  <TableCell className="px-4 py-3 text-right font-mono text-sm font-medium text-stone-800 tabular-nums">
                    {h.valuationChf !== null ? formatCurrency(h.valuationChf, 'CHF') : '\u2014'}
                  </TableCell>

                  {/* Weight % */}
                  <TableCell className="px-4 py-3 text-right text-xs text-stone-500 tabular-nums">
                    {h.portfolioPercentage !== null
                      ? `${h.portfolioPercentage.toFixed(1)}%`
                      : '\u2014'}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <ISINMapperDialog
        isin={mapperState.isin}
        securityName={mapperState.securityName}
        open={mapperState.open}
        onClose={() => setMapperState((s) => ({ ...s, open: false }))}
      />
    </>
  );
}
