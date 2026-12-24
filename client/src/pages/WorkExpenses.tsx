import { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell as PieCell,
} from 'recharts';
import { Briefcase, Download } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { useWorkExpenses } from '@/hooks/useWorkExpenses';
import { formatCurrency, formatCompact } from '@/utils/formatCurrency';
import { csvCell } from '@/utils/csv';
import { formatDate } from '@/utils/formatDate';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Badge } from '@/components/ui/badge';
import type { WorkExpenseTransaction } from '@/api/workExpenses';
import { ExpenseReportUpload } from '@/components/work-expenses/ExpenseReportUpload';
import { toLocalIsoDate } from '@/utils/formatDate';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type TimeRange = 'all' | 'ytd' | '12m' | '6m';

function getDateRange(range: TimeRange): { dateFrom?: string; dateTo?: string } {
  if (range === 'all') return {};
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (range === 'ytd') return { dateFrom: `${now.getFullYear()}-01-01`, dateTo: today };
  const months = range === '12m' ? 12 : 6;
  const from = new Date(now.getFullYear(), now.getMonth() - months + 1, 1);
  return {
    dateFrom: `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-01`,
    dateTo: today,
  };
}

function formatMonthLabel(month: string): string {
  const [y, m] = month.split('-');
  return `${MONTH_NAMES[parseInt(m!, 10) - 1]} ${y!.slice(2)}`;
}

interface TooltipPayload {
  value: number;
  payload: { month: string; amount: number };
}

function BarTooltip({ active, payload }: { active?: boolean; payload?: TooltipPayload[] }) {
  if (!active || !payload?.[0]) return null;
  return (
    <div className="rounded-lg border border-stone-200 bg-white px-3 py-2 shadow-md">
      <p className="text-xs font-medium text-stone-600">{payload[0].payload.month}</p>
      <p className="text-sm font-semibold text-stone-900">{formatCurrency(payload[0].value)}</p>
    </div>
  );
}

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card>
      <CardContent className="p-5">
        <p className="text-xs font-medium uppercase tracking-wider text-stone-400">{label}</p>
        <p className="mt-1 text-xl font-semibold text-stone-900">{value}</p>
        {sub && <p className="mt-0.5 text-xs text-stone-400">{sub}</p>}
      </CardContent>
    </Card>
  );
}

function TransactionRow({ tx }: { tx: WorkExpenseTransaction }) {
  return (
    <div className="flex items-center gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-stone-800">
          {tx.merchant || tx.description}
        </p>
        <div className="mt-0.5 flex items-center gap-2">
          <span className="text-xs text-stone-400">{formatDate(tx.date)}</span>
          {tx.category && (
            <>
              <span className="text-xs text-stone-300">&middot;</span>
              <Badge variant="secondary" className="text-[10px] font-medium">
                {tx.category}
              </Badge>
            </>
          )}
        </div>
      </div>
      <div className="text-right shrink-0">
        <p className="text-sm font-semibold text-stone-900">{formatCurrency(tx.amountChf)}</p>
        {tx.currency !== 'CHF' && (
          <p className="text-[10px] text-stone-400">{formatCurrency(Math.abs(tx.amount), tx.currency)}</p>
        )}
      </div>
    </div>
  );
}

function exportCSV(transactions: WorkExpenseTransaction[]) {
  const header = 'Date,Merchant,Description,Amount CHF,Currency,Original Amount,Category\n';
  const rows = transactions.map(t => [
    csvCell(t.date), csvCell(t.merchant), csvCell(t.description), t.amountChf.toFixed(2),
    csvCell(t.currency), Math.abs(t.amount).toFixed(2), csvCell(t.category),
  ].join(',')).join('\n');
  const blob = new Blob([header + rows], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `work-expenses-${toLocalIsoDate()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

const PIE_COLORS = ['#4a7c59', '#6b9e7a', '#8fb89d', '#b3d1bf', '#78716c', '#a8a29e', '#d6d3d1', '#e7e5e4'];

export default function WorkExpenses() {
  const [range, setRange] = useState<TimeRange>('all');
  const { dateFrom, dateTo } = getDateRange(range);
  const { data, isLoading } = useWorkExpenses(dateFrom, dateTo);

  const monthChart = useMemo(() => {
    if (!data?.byMonth) return [];
    return data.byMonth.map(m => ({
      month: formatMonthLabel(m.month),
      amount: m.amount,
    }));
  }, [data]);

  const pieData = useMemo(() => {
    if (!data?.byCategory) return [];
    return data.byCategory.map(c => ({
      name: c.category,
      value: c.amount,
      count: c.count,
    }));
  }, [data]);

  return (
    <PageLayout
      title="Work Expenses"
      description="Expenses your employer repays. Upload an expense report to flag them in one go; flagged payments stay out of personal spending."
      actions={
        <div className="flex items-center gap-2">
          {/* The tagging control lives on the transactions list; without this
              link the page is a dead end for anyone wanting to add expenses. */}
          <Button variant="outline" asChild>
            <Link to="/transactions">
              <Briefcase className="size-4" />
              Tag expenses
            </Link>
          </Button>
          {data && data.transactions.length > 0 && (
            <Button variant="outline" onClick={() => exportCSV(data.transactions)}>
              <Download className="size-4" />
              Export CSV
            </Button>
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        <ExpenseReportUpload />

        {/* Time range toggle */}
        <div className="flex items-center gap-3">
          <ToggleGroup
            type="single"
            value={range}
            onValueChange={(v) => { if (v) setRange(v as TimeRange); }}
            className="rounded-lg border border-stone-200 bg-white p-0.5"
          >
            <ToggleGroupItem value="6m" className="rounded-md px-3 py-1 text-xs font-medium">6M</ToggleGroupItem>
            <ToggleGroupItem value="12m" className="rounded-md px-3 py-1 text-xs font-medium">12M</ToggleGroupItem>
            <ToggleGroupItem value="ytd" className="rounded-md px-3 py-1 text-xs font-medium">YTD</ToggleGroupItem>
            <ToggleGroupItem value="all" className="rounded-md px-3 py-1 text-xs font-medium">All</ToggleGroupItem>
          </ToggleGroup>
        </div>

        {/* Summary cards */}
        {isLoading ? (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}
          </div>
        ) : data ? (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <StatCard
              label="Total Expenses"
              value={formatCurrency(data.totalAmount)}
              sub={`${data.transactionCount} transactions`}
            />
            <StatCard
              label="Avg per Month"
              value={formatCurrency(data.byMonth.length > 0 ? data.totalAmount / data.byMonth.length : 0)}
            />
            <StatCard
              label="Largest Category"
              value={data.byCategory[0]?.category || '-'}
              sub={data.byCategory[0] ? formatCurrency(data.byCategory[0].amount) : undefined}
            />
            <StatCard
              label="Categories"
              value={String(data.byCategory.length)}
            />
          </div>
        ) : null}

        {/* Charts row */}
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Monthly bar chart */}
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-semibold uppercase tracking-wider text-stone-400">
                Monthly Work Expenses
              </CardTitle>
            </CardHeader>
            <CardContent>
              {isLoading ? (
                <Skeleton className="h-48" />
              ) : monthChart.length > 0 ? (
                <ResponsiveContainer width="100%" height={220}>
                  <BarChart data={monthChart} margin={{ top: 0, right: 10, left: 0, bottom: 0 }}>
                    <XAxis dataKey="month" tick={{ fontSize: 10, fill: '#a8a29e' }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 10, fill: '#a8a29e' }} axisLine={false} tickLine={false} tickFormatter={formatCompact} width={50} />
                    <Tooltip content={<BarTooltip />} cursor={{ fill: '#f5f5f4' }} />
                    <Bar dataKey="amount" fill="#4a7c59" radius={[4, 4, 0, 0]} barSize={24} />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <p className="py-12 text-center text-sm text-stone-400">No data</p>
              )}
            </CardContent>
          </Card>

          {/* Category breakdown pie */}
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-semibold uppercase tracking-wider text-stone-400">
                By Category
              </CardTitle>
            </CardHeader>
            <CardContent>
              {isLoading ? (
                <Skeleton className="h-48" />
              ) : pieData.length > 0 ? (
                <div className="flex items-center gap-6">
                  <ResponsiveContainer width={160} height={160}>
                    <PieChart>
                      <Pie
                        data={pieData}
                        cx="50%"
                        cy="50%"
                        innerRadius={45}
                        outerRadius={75}
                        dataKey="value"
                        stroke="none"
                      >
                        {pieData.map((_, idx) => (
                          <PieCell key={idx} fill={PIE_COLORS[idx % PIE_COLORS.length]} />
                        ))}
                      </Pie>
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                    {pieData.map((item, idx) => (
                      <div key={item.name} className="flex items-center gap-2">
                        <span className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: PIE_COLORS[idx % PIE_COLORS.length] }} />
                        <span className="truncate text-xs text-stone-600">{item.name}</span>
                        <span className="ml-auto shrink-0 text-xs font-medium text-stone-800">{formatCurrency(item.value)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="py-12 text-center text-sm text-stone-400">No data</p>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Transaction list */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-stone-400">
              <Briefcase className="size-4" />
              All Work Transactions
            </CardTitle>
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <div className="flex flex-col gap-2">
                {Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-12" />)}
              </div>
            ) : data && data.transactions.length > 0 ? (
              <div className="divide-y divide-stone-50">
                {data.transactions.map(tx => (
                  <TransactionRow key={tx.id} tx={tx} />
                ))}
              </div>
            ) : (
              <p className="py-12 text-center text-sm text-stone-400">No work-related expenses found</p>
            )}
          </CardContent>
        </Card>
      </div>
    </PageLayout>
  );
}
