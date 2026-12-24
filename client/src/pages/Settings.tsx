import { useEffect, useState } from 'react';
import {
  Key,
  Download,
  Info,
  Users,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import { ApiKeys } from '@/components/settings/ApiKeys';
import { AiProvider } from '@/components/settings/AiProvider';
import { PageLayout } from '@/components/layout/PageLayout';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchSettings, fetchFxRates, fetchSaxoStatus } from '@/api/settings';
import { formatCurrency } from '@/utils/formatCurrency';
import { formatDate } from '@/utils/formatDate';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table';
import { toLocalIsoDate } from '@/utils/formatDate';
import { isSaxoConnected, saxoStatusPollInterval } from '@/utils/saxoConnect';

// ---- Accounts Tab ----
interface BankAccount {
  id: number;
  name: string;
  source: string;
  currency: string;
  currentBalance: number | null;
  lastUpdated: string | null;
}

function AccountsTab() {
  const { data: accounts = [], isLoading } = useQuery<BankAccount[]>({
    queryKey: ['accounts'],
    queryFn: async () => {
      const res = await api.get<{ success: boolean; data: BankAccount[] }>('/accounts');
      return res.data.data;
    },
  });

  return (
    <div>
      <h2 className="mb-4 text-sm font-semibold text-stone-700">Bank & Card Accounts</h2>
      {isLoading ? (
        <div className="flex flex-col gap-3">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-14 rounded-lg" />
          ))}
        </div>
      ) : accounts.length === 0 ? (
        <div className="rounded-lg border border-stone-200 bg-stone-50 p-8 text-center">
          <p className="text-sm text-stone-400">
            No accounts found. Import transactions to create accounts automatically.
          </p>
        </div>
      ) : (
        <Card>
          <CardContent className="p-0">
            <div className="divide-y divide-stone-100">
              {accounts.map((account) => (
                <div key={account.id} className="flex items-center justify-between px-5 py-4">
                  <div>
                    <p className="text-sm font-medium text-stone-900">{account.name}</p>
                    <p className="text-xs text-stone-400 capitalize">
                      {account.source} · {account.currency}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-semibold text-stone-900">
                      {account.currentBalance !== null
                        ? formatCurrency(account.currentBalance, account.currency)
                        : '—'}
                    </p>
                    {account.lastUpdated && (
                      <p className="text-xs text-stone-400">
                        Updated {formatDate(account.lastUpdated.split('T')[0])}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ---- API Keys Tab ----
function ApiKeysTab() {
  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });
  const queryClient = useQueryClient();
  // Saxo's sign-in finishes on another tab, so watch for the connection instead of asking for a reload.
  const [saxoWaitingSince, setSaxoWaitingSince] = useState<number | null>(null);
  const { data: saxo } = useQuery({
    queryKey: ['saxo'],
    queryFn: fetchSaxoStatus,
    refetchInterval: (query) => saxoStatusPollInterval(query.state.data, saxoWaitingSince, Date.now()),
    refetchIntervalInBackground: true,
  });
  const saxoConnected = isSaxoConnected(saxo);
  useEffect(() => {
    // The sign-in also synced holdings and balances. Polling stops by itself once connected.
    if (saxoWaitingSince !== null && saxoConnected) void queryClient.invalidateQueries();
  }, [saxoConnected, saxoWaitingSince, queryClient]);
  const features = settings?.features;
  const chatGpt = features?.aiProvider === 'chatgpt';
  const provider = chatGpt ? 'ChatGPT plan' : features?.aiProvider === 'openai-compatible' ? 'OpenAI-compatible' : 'Ollama';
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h2 className="mb-1 text-sm font-semibold text-stone-700">External Service Status</h2>
        <div className="mt-3 flex flex-col gap-2">
          {[
            { label: 'Finnhub (price data)', enabled: features?.finnhubEnabled },
            { label: 'Zerion (crypto positions)', enabled: features?.zerionEnabled },
            { label: 'Kraken (balances)', enabled: features?.krakenEnabled, status: 'Configured' },
            { label: 'Saxo (broker holdings)', enabled: saxoConnected, status: 'Connected', off: saxo?.configured ? 'Not connected' : undefined },
            {
              label: features?.aiEnabled && features.aiModel ? `${provider} · ${features.aiModel}` : `${provider} (AI)`,
              enabled: chatGpt ? features?.aiModelListed : features?.aiEnabled,
              status: chatGpt ? 'Signed in' : features?.aiModelListed ? 'Model listed' : 'Configured',
              off: chatGpt ? 'Not signed in' : undefined,
            },
          ].map((item) => (
            <div
              key={item.label}
              className="flex items-center justify-between gap-3 rounded-lg border border-stone-200 bg-white px-4 py-3"
            >
              <span className="min-w-0 wrap-anywhere text-sm text-stone-700">{item.label}</span>
              {item.enabled ? (
                <span className="flex items-center gap-1.5 text-xs font-medium text-emerald-600">
                  <CheckCircle2 className="size-3.5" />
                  {item.status ?? 'Configured'}
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-xs font-medium text-stone-400">
                  <XCircle className="size-3.5" />
                  {item.off ?? 'Not configured'}
                </span>
              )}
            </div>
          ))}
        </div>
        {saxo?.connectUrl && !saxoConnected && (
          <p className="mt-2 text-xs text-stone-500">
            <a
              href={saxo.connectUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
              onClick={() => setSaxoWaitingSince(Date.now())}
            >
              Connect to Saxo
            </a>{' '}
            to give the app read access. This page updates once you have signed in.
          </p>
        )}
      </div>

      <ApiKeys />

      <AiProvider />

      {/* Exchange rates */}
      <FxRatesSection />
    </div>
  );
}

function FxRatesSection() {
  const { data: rates = [] } = useQuery({
    queryKey: ['fx-rates'],
    queryFn: fetchFxRates,
  });

  if (rates.length === 0) return null;

  return (
    <div>
      <h2 className="mb-3 text-sm font-semibold text-stone-700">Exchange Rates (Latest)</h2>
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Pair</TableHead>
                <TableHead className="text-right">Rate</TableHead>
                <TableHead className="text-right">Date</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rates.slice(0, 8).map((rate) => (
                <TableRow key={rate.id}>
                  <TableCell className="font-medium text-stone-700">
                    {rate.baseCurrency}/{rate.targetCurrency}
                  </TableCell>
                  <TableCell className="text-right font-semibold text-stone-900">
                    {rate.rate.toFixed(4)}
                  </TableCell>
                  <TableCell className="text-right text-xs text-stone-400">
                    {formatDate(rate.date)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

// ---- Export Tab ----
function ExportTab() {
  const [exporting, setExporting] = useState(false);
  const [failed, setFailed] = useState(false);

  async function downloadTransactions() {
    setExporting(true);
    try {
      const res = await fetch('/api/transactions/export/csv');
      setFailed(!res.ok);
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `budget-export-${toLocalIsoDate()}.csv`;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch {
      setFailed(true);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-sm font-semibold text-stone-700">Data Export</h2>

      <Card>
        <CardContent className="p-5">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-stone-900">Transaction History (CSV)</p>
              <p className="mt-0.5 text-xs text-stone-400">
                Export all transactions with categories and amounts
              </p>
              {failed && <p className="mt-1 text-xs text-rose-500">The export failed. Please try again.</p>}
            </div>
            <Button
              variant="outline"
              onClick={downloadTransactions}
              disabled={exporting}
            >
              <Download className="size-4" />
              {exporting ? 'Exporting...' : 'Export CSV'}
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="rounded-xl border border-stone-200 bg-stone-50 p-5">
        <p className="text-sm text-stone-600 font-medium">Database Backup</p>
        <p className="mt-1 text-xs text-stone-500">
          Use the backup command in the README to create a complete SQLite snapshot.
          Copying the database file alone can miss recent transactions.
          Keep backups encrypted because they include financial data and any linked Saxo tokens.
          They leave out API keys entered in Settings, so keep those somewhere safe too.
        </p>
      </div>
    </div>
  );
}

// ---- About Tab ----
function AboutTab() {
  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-sm font-semibold text-stone-700">About</h2>

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableBody>
              {[
                { label: 'App Version', value: settings?.appVersion ?? '—' },
                { label: 'Base Currency', value: settings?.baseCurrency ?? 'CHF' },
                {
                  label: 'Pillar 3a Annual Limit',
                  value: `CHF ${settings?.pillar3aAnnualLimit?.toLocaleString('de-CH') ?? '—'}`,
                },
                { label: 'Stack', value: 'React + Vite + Express + SQLite' },
                { label: 'Protocol', value: 'REST API on localhost:3001' },
              ].map((item) => (
                <TableRow key={item.label}>
                  <TableCell className="text-stone-600">{item.label}</TableCell>
                  <TableCell className="text-right font-medium text-stone-900">{item.value}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <div className="rounded-xl border border-stone-200 bg-stone-50 p-5 text-xs text-stone-500 leading-relaxed">
        This is a local-first Swiss household finance tracker. All data stays on your machine.
        No cloud sync, no external accounts required. The server runs locally on port 3001.
      </div>
    </div>
  );
}

// ---- Main Page ----
export default function SettingsPage() {
  return (
    <PageLayout title="Settings" description="Manage accounts, API keys, and app configuration">
      <Tabs defaultValue="accounts" orientation="vertical" className="gap-6">
        {/* Sidebar nav */}
        <TabsList className="flex h-auto w-48 shrink-0 flex-col items-stretch bg-transparent p-0 gap-1">
          <TabsTrigger value="accounts" className="justify-start gap-3 px-3 py-2.5 data-[state=active]:bg-stone-900 data-[state=active]:text-white">
            <Users className="size-4" />
            Accounts
          </TabsTrigger>
          <TabsTrigger value="api-keys" className="justify-start gap-3 px-3 py-2.5 data-[state=active]:bg-stone-900 data-[state=active]:text-white">
            <Key className="size-4" />
            API Keys
          </TabsTrigger>
          <TabsTrigger value="export" className="justify-start gap-3 px-3 py-2.5 data-[state=active]:bg-stone-900 data-[state=active]:text-white">
            <Download className="size-4" />
            Export
          </TabsTrigger>
          <TabsTrigger value="about" className="justify-start gap-3 px-3 py-2.5 data-[state=active]:bg-stone-900 data-[state=active]:text-white">
            <Info className="size-4" />
            About
          </TabsTrigger>
        </TabsList>

        {/* Content */}
        <div className="flex-1">
          <Card>
            <CardContent className="p-6">
              <TabsContent value="accounts" className="mt-0">
                <AccountsTab />
              </TabsContent>
              <TabsContent value="api-keys" className="mt-0">
                <ApiKeysTab />
              </TabsContent>
              <TabsContent value="export" className="mt-0">
                <ExportTab />
              </TabsContent>
              <TabsContent value="about" className="mt-0">
                <AboutTab />
              </TabsContent>
            </CardContent>
          </Card>
        </div>
      </Tabs>
    </PageLayout>
  );
}
