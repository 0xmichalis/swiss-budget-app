import { useEffect, useRef, useState, type ReactNode } from 'react';
import { RefreshCw, Upload, AlertTriangle, TrendingUp, TrendingDown } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { HoldingsTable } from '@/components/investments/HoldingsTable';
import { AssetAllocation } from '@/components/charts/AssetAllocation';
import { CurrencyAllocation } from '@/components/charts/CurrencyAllocation';
import {
  useHoldings,
  usePortfolioSummary,
  useRefreshPrices,
  useISINMappings,
  useUnresolvedISINs,
  usePreviewInvestmentPdf,
  useImportInvestmentPdf,
  useIbkrStatus,
  useSyncIbkr,
} from '@/hooks/useInvestments';
import type { InvestmentImportPreview, InvestmentPdfProvider } from '@/api/investments';
import { apiErrorMessage } from '@/api/client';
import { getPriceFreshness } from '@/hooks/useLivePrices';
import { formatCurrency } from '@/utils/formatCurrency';
import { cn } from '@/utils/cn';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface PendingInvestmentImport {
  provider: InvestmentPdfProvider;
  file: File;
  preview: InvestmentImportPreview;
  /** The user chose to import despite missing rows. */
  acceptIncomplete: boolean;
}

const providerLabels: Record<InvestmentPdfProvider, string> = {
  yuh: 'Yuh PDF',
  viac: 'VIAC PDF',
  saxo: 'Saxo PDF',
};

export default function Investments() {
  const yuhFileInputRef = useRef<HTMLInputElement>(null);
  const viacFileInputRef = useRef<HTMLInputElement>(null);
  const saxoFileInputRef = useRef<HTMLInputElement>(null);
  const [pendingImport, setPendingImport] = useState<PendingInvestmentImport | null>(null);

  const { data: holdings, isLoading, isError } = useHoldings();
  const { data: mappings } = useISINMappings();
  const { mutate: refreshPrices, isPending: isRefreshing } = useRefreshPrices();
  const { mutate: previewInvestmentPdf, isPending: isPreviewing } = usePreviewInvestmentPdf();
  const { mutate: importInvestmentPdf, isPending: isImporting } = useImportInvestmentPdf();
  const { data: ibkr } = useIbkrStatus();
  const ibkrSync = useSyncIbkr();
  const isProcessing = isPreviewing || isImporting;

  const summary = usePortfolioSummary(holdings);
  const unresolvedISINs = useUnresolvedISINs(holdings, mappings);

  const { isStale: pricesStale, minutesOld } = getPriceFreshness(summary.lastPriceUpdate);

  // Nothing refreshes prices in the background, so opening the page could show old quotes. Refresh once on open when they are stale.
  const autoRefreshed = useRef(false);
  // An ISIN is enough: the refresh looks up its ticker.
  const canBePriced = (holdings ?? []).some((h) => h.ticker || h.isin);
  useEffect(() => {
    if (autoRefreshed.current || isLoading || !canBePriced || !pricesStale) return;
    autoRefreshed.current = true;
    refreshPrices();
  }, [isLoading, canBePriced, pricesStale, refreshPrices]);

  function handlePdfFileChange(provider: InvestmentPdfProvider, e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) {
      e.target.value = '';
      return;
    }
    previewInvestmentPdf(
      { provider, file },
      {
        onSuccess: (preview) => {
          setPendingImport({ provider, file, preview, acceptIncomplete: false });
        },
      },
    );
    e.target.value = '';
  }

  function handleConfirmImport() {
    if (!pendingImport) return;
    importInvestmentPdf(
      { provider: pendingImport.provider, file: pendingImport.file, acceptIncomplete: pendingImport.acceptIncomplete },
      {
        onSuccess: () => {
          setPendingImport(null);
        },
      },
    );
  }

  const pnlPositive = (summary.unrealizedPnl ?? 0) >= 0;

  const actions = (
    <div className="flex items-center gap-2">
      <Button
        variant="outline"
        onClick={() => yuhFileInputRef.current?.click()}
        disabled={isProcessing}
      >
        <Upload size={14} />
        {isPreviewing ? 'Checking...' : 'Yuh PDF'}
      </Button>
      <Button
        variant="outline"
        onClick={() => viacFileInputRef.current?.click()}
        disabled={isProcessing}
      >
        <Upload size={14} />
        {isPreviewing ? 'Checking...' : 'VIAC PDF'}
      </Button>
      <Button
        variant="outline"
        onClick={() => saxoFileInputRef.current?.click()}
        disabled={isProcessing}
      >
        <Upload size={14} />
        {isPreviewing ? 'Checking...' : 'Saxo PDF'}
      </Button>
      {ibkr?.configured && (
        <Button variant="outline" onClick={() => ibkrSync.mutate(undefined, { onSuccess: () => refreshPrices() })} disabled={ibkrSync.isPending}>
          <RefreshCw size={14} className={ibkrSync.isPending ? 'animate-spin' : ''} />
          {ibkrSync.isPending ? 'Syncing IBKR...' : 'Sync IBKR'}
        </Button>
      )}
      <Button
        onClick={() => refreshPrices()}
        disabled={isRefreshing}
      >
        <RefreshCw size={14} className={isRefreshing ? 'animate-spin' : ''} />
        Refresh Prices
      </Button>
      <input
        ref={yuhFileInputRef}
        type="file"
        accept=".pdf"
        className="hidden"
        onChange={(e) => handlePdfFileChange('yuh', e)}
      />
      <input
        ref={viacFileInputRef}
        type="file"
        accept=".pdf"
        className="hidden"
        onChange={(e) => handlePdfFileChange('viac', e)}
      />
      <input
        ref={saxoFileInputRef}
        type="file"
        accept=".pdf"
        className="hidden"
        onChange={(e) => handlePdfFileChange('saxo', e)}
      />
    </div>
  );

  return (
    <PageLayout
      title="Investments"
      description="Portfolio holdings and live market data"
      actions={actions}
    >
      {ibkrSync.isError && (
        <p role="alert" className="mb-6 text-sm text-red-600">{apiErrorMessage(ibkrSync.error)}</p>
      )}
      {ibkrSync.data && (
        <div role="status" className="mb-6 text-sm text-stone-600">
          IBKR report of {ibkrSync.data.snapshotDate}: {ibkrSync.data.positions} position(s), {ibkrSync.data.cashAccounts} cash balance(s).
          {ibkrSync.data.missingRates.length > 0 && (
            <p className="text-amber-700">
              No exchange rate for {ibkrSync.data.missingRates.join(', ')}. Positions count as 0 and cash at face value.
            </p>
          )}
          {ibkrSync.data.unvaluedPositions.length > 0 && (
            <p className="text-amber-700">
              Futures and CFDs are listed without a value: {ibkrSync.data.unvaluedPositions.join(', ')}.
            </p>
          )}
        </div>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Summary row                                                         */}
      {/* ------------------------------------------------------------------ */}
      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        {/* Total value */}
        <Card>
          <CardContent className="p-5">
            <p className="text-xs font-medium uppercase tracking-wide text-stone-400">Total Value</p>
            <p className="mt-1 text-3xl font-semibold tabular-nums text-stone-900">
              {formatCurrency(summary.totalValueChf, 'CHF')}
            </p>
            {(summary.lastPriceUpdate || summary.snapshotDate) && (
              <p className="mt-1 text-[11px] text-stone-400">
                Snapshot: {summary.lastPriceUpdate
                  ? new Date(summary.lastPriceUpdate).toLocaleDateString('sv-SE')
                  : summary.snapshotDate}
              </p>
            )}
          </CardContent>
        </Card>

        {/* Unrealized P&L */}
        <Card>
          <CardContent className="p-5">
            <p className="text-xs font-medium uppercase tracking-wide text-stone-400">Unrealized P&L</p>
            <div className="mt-1 flex items-center gap-2">
              {pnlPositive ? (
                <TrendingUp size={18} className="text-emerald-500" />
              ) : (
                <TrendingDown size={18} className="text-red-500" />
              )}
              <p
                className={cn(
                  'text-3xl font-semibold tabular-nums',
                  pnlPositive ? 'text-emerald-600' : 'text-red-500',
                )}
              >
                {pnlPositive ? '+' : ''}
                {formatCurrency(summary.unrealizedPnl, 'CHF')}
              </p>
            </div>
            <p className="mt-1 text-[11px] text-stone-400">vs. avg purchase price</p>
          </CardContent>
        </Card>

        {/* Price freshness */}
        <Card>
          <CardContent className="p-5">
            <p className="text-xs font-medium uppercase tracking-wide text-stone-400">Last Price Update</p>
            {summary.lastPriceUpdate ? (
              <>
                <p className="mt-1 text-lg font-semibold text-stone-800">
                  {new Date(summary.lastPriceUpdate).toLocaleTimeString('de-CH', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </p>
                {pricesStale && minutesOld !== null && (
                  <div className="mt-1.5 flex items-center gap-1 text-[11px] text-amber-600">
                    <AlertTriangle size={11} />
                    {isRefreshing ? 'Refreshing prices…' : `Prices are ${minutesOld} min old — consider refreshing`}
                  </div>
                )}
                {!pricesStale && (
                  <p className="mt-1 text-[11px] text-emerald-600">Prices are fresh</p>
                )}
              </>
            ) : (
              <p className="mt-1 text-sm text-stone-400 italic">No prices loaded</p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Unresolved ISIN warning                                             */}
      {/* ------------------------------------------------------------------ */}
      {unresolvedISINs.length > 0 && (
        <div className="mb-6 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-500" />
          <div>
            <p className="text-sm font-medium text-amber-800">
              {unresolvedISINs.length} ISIN{unresolvedISINs.length > 1 ? 's' : ''} without a ticker
              mapping — live prices unavailable
            </p>
            <p className="mt-0.5 text-xs text-amber-700">
              Click the yellow "Map" badge next to any holding in the table below to add a
              ticker manually.
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {unresolvedISINs.map((isin) => (
                <span
                  key={isin}
                  className="rounded bg-amber-200 px-1.5 py-0.5 font-mono text-[11px] text-amber-800"
                >
                  {isin}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Allocation charts                                                   */}
      {/* ------------------------------------------------------------------ */}
      {holdings && holdings.length > 0 && (
        <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Card>
            <CardContent className="p-5">
              <h3 className="mb-3 text-sm font-medium text-stone-700">Asset Allocation</h3>
              <AssetAllocation allocation={summary.assetAllocation} />
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <h3 className="mb-3 text-sm font-medium text-stone-700">Currency Allocation</h3>
              <CurrencyAllocation allocation={summary.currencyAllocation} />
            </CardContent>
          </Card>
        </div>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Holdings table                                                      */}
      {/* ------------------------------------------------------------------ */}
      {isLoading && (
        <Card>
          <CardContent className="flex h-48 items-center justify-center text-sm text-stone-400">
            Loading holdings...
          </CardContent>
        </Card>
      )}

      {isError && (
        <div className="flex h-48 items-center justify-center rounded-xl border border-red-100 bg-red-50 text-sm text-red-600">
          Failed to load holdings. Check server connection.
        </div>
      )}

      {!isLoading && !isError && (
        <HoldingsTable holdings={holdings ?? []} unresolvedISINs={unresolvedISINs} />
      )}

      <InvestmentImportDialog
        pendingImport={pendingImport}
        isImporting={isImporting}
        onAcceptIncomplete={(acceptIncomplete) => setPendingImport((p) => p && { ...p, acceptIncomplete })}
        onClose={() => setPendingImport(null)}
        onConfirm={handleConfirmImport}
      />
    </PageLayout>
  );
}

function InvestmentImportDialog({
  pendingImport,
  isImporting,
  onAcceptIncomplete,
  onClose,
  onConfirm,
}: {
  pendingImport: PendingInvestmentImport | null;
  isImporting: boolean;
  onAcceptIncomplete: (accept: boolean) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const preview = pendingImport?.preview;
  const impact = preview?.impact;
  const changedHoldings = impact?.changedHoldings.slice(0, 5) ?? [];
  const addedHoldings = impact?.addedHoldings.slice(0, 5) ?? [];
  const removedHoldings = impact?.removedHoldings.slice(0, 5) ?? [];
  const changePositive = (impact?.valueChangeChf ?? 0) >= 0;
  const blocked = !pendingImport || (!pendingImport.preview.statementCheck.complete && !pendingImport.acceptIncomplete);

  return (
    <Dialog open={Boolean(pendingImport)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <DialogTitle>Confirm investment import</DialogTitle>
            {pendingImport && <Badge variant="outline">{providerLabels[pendingImport.provider]}</Badge>}
          </div>
          <DialogDescription>
            Review the parsed PDF impact before anything is written to your portfolio data.
          </DialogDescription>
        </DialogHeader>

        {preview && impact && (
          <div className="space-y-4">
            <StatementCheckPanel
              preview={preview}
              accepted={pendingImport?.acceptIncomplete ?? false}
              onAccept={onAcceptIncomplete}
            />

            {impact.replacingSameDate && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                This will replace {impact.existingSameDateHoldings} existing {impact.source} holding
                {impact.existingSameDateHoldings === 1 ? '' : 's'} for {impact.snapshotDate}.
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <ImpactMetric label="Snapshot" value={impact.snapshotDate} />
              <ImpactMetric label="Holdings" value={String(impact.importedHoldings)} />
              <ImpactMetric label="New Value" value={formatCurrency(impact.newInvestmentValueChf, 'CHF')} />
            </div>

            <div className="rounded-lg border border-stone-200 p-4">
              <p className="text-xs font-medium uppercase tracking-wide text-stone-400">Change versus previous snapshot</p>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <p className={cn('text-2xl font-semibold tabular-nums', changePositive ? 'text-emerald-600' : 'text-red-500')}>
                  {impact.valueChangeChf === null
                    ? 'No prior snapshot'
                    : `${changePositive ? '+' : ''}${formatCurrency(impact.valueChangeChf, 'CHF')}`}
                </p>
                {impact.valueChangePercent !== null && (
                  <p className={cn('text-sm tabular-nums', changePositive ? 'text-emerald-600' : 'text-red-500')}>
                    {changePositive ? '+' : ''}
                    {impact.valueChangePercent.toFixed(2)}%
                  </p>
                )}
              </div>
              <p className="mt-1 text-xs text-stone-500">
                Previous: {impact.previousSnapshotDate
                  ? `${impact.previousSnapshotDate} · ${formatCurrency(impact.previousInvestmentValueChf ?? 0, 'CHF')}`
                  : 'none found for this provider'}
              </p>
            </div>

            {impact.cashAccounts.length > 0 && (
              <ImpactSection title="Cash balance updates">
                {impact.cashAccounts.map((account) => (
                  <ImpactRow
                    key={`${account.currency}-${account.name}`}
                    label={`${account.name} (${account.currency})`}
                    value={formatCurrency(account.balance, account.currency)}
                  />
                ))}
              </ImpactSection>
            )}

            {addedHoldings.length > 0 && (
              <ImpactSection title="Added holdings">
                {addedHoldings.map((holding) => (
                  <ImpactRow
                    key={holding.key}
                    label={holding.securityName}
                    value={formatCurrency(holding.valuationChf ?? 0, 'CHF')}
                  />
                ))}
              </ImpactSection>
            )}

            {removedHoldings.length > 0 && (
              <ImpactSection title="Removed holdings">
                {removedHoldings.map((holding) => (
                  <ImpactRow
                    key={holding.key}
                    label={holding.securityName}
                    value={formatCurrency(holding.valuationChf ?? 0, 'CHF')}
                  />
                ))}
              </ImpactSection>
            )}

            {changedHoldings.length > 0 && (
              <ImpactSection title="Largest holding changes">
                {changedHoldings.map((holding) => {
                  const positive = (holding.changeChf ?? 0) >= 0;
                  return (
                    <ImpactRow
                      key={holding.key}
                      label={holding.securityName}
                      value={`${positive ? '+' : ''}${formatCurrency(holding.changeChf ?? 0, 'CHF')}`}
                      valueClassName={positive ? 'text-emerald-600' : 'text-red-500'}
                    />
                  );
                })}
              </ImpactSection>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isImporting}>
            Cancel
          </Button>
          <Button onClick={onConfirm} disabled={isImporting || blocked}>
            {isImporting ? 'Importing...' : 'Approve Import'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const MAX_LISTED_ROWS = 5;

/** Compares the rows read with the statement's own total, and asks before an incomplete import. */
function StatementCheckPanel({
  preview: { statementCheck: check, parseErrors },
  accepted,
  onAccept,
}: {
  preview: InvestmentImportPreview;
  accepted: boolean;
  onAccept: (accept: boolean) => void;
}) {
  const chf = (value: number) => formatCurrency(value, 'CHF');
  const difference = check.differenceChf ?? 0;
  const skipped = check.skippedChf > 0 && <p>{chf(check.skippedChf)} in SWQ is on the statement but is not imported.</p>;

  if (check.complete) {
    return (
      <div className="space-y-1 rounded-lg border border-stone-200 p-3 text-sm text-stone-600">
        {check.statedChf === null ? (
          <p>
            This import can't be checked against a total on the statement. The rows read add up
            to {chf(check.readChf)}. Compare that with your statement before you approve.
          </p>
        ) : (
          <p>The imported rows match the statement total of {chf(check.statedChf)}.</p>
        )}
        {skipped}
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
      {check.statedChf === null ? (
        <p className="font-medium">
          Some rows could not be read. The rest add up to {chf(check.readChf)}, which can't be checked against a total
          on the statement.
        </p>
      ) : (
        <p className="font-medium">
          The statement total is {chf(check.statedChf)}, but the rows read add up to {chf(check.readChf)}.{' '}
          {chf(Math.abs(difference))} {difference > 0 ? 'is missing' : 'too much was read'}.
        </p>
      )}
      {skipped}
      {parseErrors.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {parseErrors.slice(0, MAX_LISTED_ROWS).map((error, i) => (
            <li key={i} className="break-all">{error.message}</li>
          ))}
          {parseErrors.length > MAX_LISTED_ROWS && <li>{parseErrors.length - MAX_LISTED_ROWS} more</li>}
        </ul>
      )}
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-[var(--color-sage-600)]"
          checked={accepted}
          onChange={(e) => onAccept(e.target.checked)}
        />
        Import anyway, with holdings missing or wrong.
      </label>
    </div>
  );
}

function ImpactMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-stone-200 p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-stone-400">{label}</p>
      <p className="mt-1 text-sm font-semibold tabular-nums text-stone-900">{value}</p>
    </div>
  );
}

function ImpactSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-stone-200 p-4">
      <p className="mb-2 text-xs font-medium uppercase tracking-wide text-stone-400">{title}</p>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function ImpactRow({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 text-sm">
      <span className="min-w-0 truncate text-stone-700">{label}</span>
      <span className={cn('shrink-0 font-medium tabular-nums text-stone-900', valueClassName)}>{value}</span>
    </div>
  );
}
