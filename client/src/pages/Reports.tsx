import { ChevronLeft, ChevronRight, TrendingUp, TrendingDown, Minus } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import { useReport } from '@/hooks/useReports';
import { ReportChat } from '@/components/reports/ReportChat';
import { formatCurrency, formatShare } from '@/utils/formatCurrency';
import { cn } from '@/utils/cn';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select';
import { useDateContext, MONTH_NAMES } from '@/contexts/DateContext';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
  Cell,
} from 'recharts';

const CURRENT_YEAR = new Date().getFullYear();
const YEAR_OPTIONS = Array.from({ length: 5 }, (_, i) => CURRENT_YEAR - i);

const CATEGORY_COLORS: Record<string, string> = {
  'Shopping': '#b8860b',
  'Groceries': '#2d6a4f',
  'Travel': '#5f8f8b',
  'Dining Out': '#c49a6c',
  'Transport': '#6b7f99',
  'Subscriptions': '#8b6eb0',
  'Entertainment': '#d4845c',
  'Insurance': '#7a8b7a',
  'Coffee': '#a0522d',
  'Housing': '#6b705c',
  'Health & Beauty': '#e8a0bf',
  'Utilities': '#4a7c8f',
  'Taxes': '#8b8b8b',
  'Flights': '#5b9bd5',
  'Hotels': '#d4a574',
  'Memberships': '#9b8ec4',
};

function getColor(category: string): string {
  return CATEGORY_COLORS[category] || '#9ca3af';
}

export default function Reports() {
  const { year, month, setYear, setMonth, goBack, goForward } = useDateContext();
  const { data: report, isLoading } = useReport(year, month);

  const monthName = MONTH_NAMES[month - 1];

  if (isLoading) {
    return (
      <PageLayout title="Monthly Report" description="Loading...">
        <div className="flex flex-col gap-6">
          <Skeleton className="h-12 w-64 rounded-xl" />
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-28 rounded-2xl" />
            ))}
          </div>
          <Skeleton className="h-64 rounded-2xl" />
        </div>
      </PageLayout>
    );
  }

  if (!report) return null;

  const { summary, comparison, byCategory, topMerchants, dailySpending } = report;

  const incomeChange = comparison.incomeChange;
  const spendingChange = comparison.spendingChange;
  const savingsRate = summary.savingsRate;

  return (
    <PageLayout
      title={`${monthName} ${year} Report`}
      description="Monthly spending report and financial overview"
    >
      <div className="flex flex-col gap-6">
        {/* Month Navigator */}
        <div className="flex items-center gap-3">
          <Button variant="outline" size="icon" onClick={goBack} aria-label="Previous month">
            <ChevronLeft size={16} />
          </Button>
          <div className="flex items-center gap-2">
            <Select value={String(month)} onValueChange={(val) => setMonth(Number(val))}>
              <SelectTrigger className="w-[140px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                {MONTH_NAMES.map((name, idx) => (
                  <SelectItem key={name} value={String(idx + 1)}>{name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={String(year)} onValueChange={(val) => setYear(Number(val))}>
              <SelectTrigger className="w-[90px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                {YEAR_OPTIONS.map((y) => (
                  <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button variant="outline" size="icon" onClick={goForward} aria-label="Next month">
            <ChevronRight size={16} />
          </Button>
        </div>

        {/* Summary Cards */}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
          <SummaryCard
            label="Income"
            value={summary.income}
            change={incomeChange}
            highlight="green"
          />
          <SummaryCard
            label="Spending"
            value={summary.spending}
            change={spendingChange}
            highlight={summary.spending > summary.income ? 'red' : 'neutral'}
            invertTrend
          />
          <SummaryCard
            label="Saved"
            value={summary.saved}
            highlight={summary.saved >= 0 ? 'green' : 'red'}
          />
          <SummaryCard
            label="Savings Rate"
            value={formatShare(savingsRate)}
            highlight={savingsRate == null ? 'neutral' : savingsRate >= 20 ? 'green' : savingsRate < 0 ? 'red' : 'neutral'}
          />
          <SummaryCard
            label="Invested"
            value={summary.invested}
            highlight="green"
          />
        </div>

        {/* Commentary / Insights */}
        {report.commentary.length > 0 && (
          <Card>
            <CardContent className="px-5 py-5">
              <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-stone-400">
                Financial Insights
              </p>
              <div className="flex flex-col gap-2.5">
                {report.commentary.map((line, i) => (
                  <div key={i} className="flex gap-3 text-sm leading-relaxed text-stone-700">
                    <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-stone-400" />
                    <span>{line}</span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Two column layout */}
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Spending by Category */}
          <Card>
            <CardContent className="px-5 py-5">
              <p className="mb-4 text-xs font-semibold uppercase tracking-wider text-stone-400">
                Spending by Category
              </p>
              <div className="h-[320px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={byCategory} layout="vertical" margin={{ left: 0, right: 10 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e7e5e4" horizontal={false} />
                    <XAxis type="number" tick={{ fontSize: 11, fill: '#78716c' }} />
                    <YAxis
                      type="category"
                      dataKey="category"
                      tick={{ fontSize: 11, fill: '#57534e' }}
                      width={100}
                    />
                    <Tooltip
                      formatter={(value) => [formatCurrency(Number(value)), 'Spent']}
                      contentStyle={{
                        borderRadius: '12px',
                        border: '1px solid #e7e5e4',
                        boxShadow: '0 4px 12px rgba(0,0,0,0.08)',
                      }}
                    />
                    <Bar dataKey="total" radius={[0, 6, 6, 0]}>
                      {byCategory.map((entry) => (
                        <Cell key={entry.category} fill={getColor(entry.category)} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>

          {/* Top Merchants */}
          <Card>
            <CardContent className="px-5 py-5">
              <p className="mb-4 text-xs font-semibold uppercase tracking-wider text-stone-400">
                Top 10 Merchants
              </p>
              <div className="flex flex-col gap-3">
                {topMerchants.map((m, i) => (
                  <div key={m.merchant} className="flex items-center gap-3">
                    <span className="w-5 text-right text-xs font-medium text-stone-400">{i + 1}</span>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-baseline justify-between gap-2">
                        <p className="truncate text-sm font-medium text-stone-800">{m.merchant}</p>
                        <p className="shrink-0 text-sm font-semibold text-stone-900">
                          {formatCurrency(m.total)}
                        </p>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between">
                        <span className="text-xs text-stone-400">{m.category}</span>
                        <span className="text-xs text-stone-400">
                          {m.count} item{m.count !== 1 ? 's' : ''}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-stone-100">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `clamp(0%, ${m.percentage ?? 0}%, 100%)`,
                            backgroundColor: getColor(m.category),
                          }}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Daily Spending Chart */}
        <Card>
          <CardContent className="px-5 py-5">
            <p className="mb-4 text-xs font-semibold uppercase tracking-wider text-stone-400">
              Daily Spending
            </p>
            <div className="h-[200px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={dailySpending} margin={{ left: 0, right: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e7e5e4" vertical={false} />
                  <XAxis
                    dataKey="date"
                    tick={{ fontSize: 10, fill: '#78716c' }}
                    tickFormatter={(d: string) => {
                      const day = parseInt(d.split('-')[2], 10);
                      return day % 5 === 1 ? String(day) : '';
                    }}
                  />
                  <YAxis tick={{ fontSize: 11, fill: '#78716c' }} />
                  <Tooltip
                    formatter={(value) => [formatCurrency(Number(value)), 'Spent']}
                    labelFormatter={(label) => {
                      const d = new Date(String(label));
                      return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
                    }}
                    contentStyle={{
                      borderRadius: '12px',
                      border: '1px solid #e7e5e4',
                      boxShadow: '0 4px 12px rgba(0,0,0,0.08)',
                    }}
                  />
                  <Bar dataKey="total" fill="#6b7f99" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>

        {/* Category Detail Table */}
        <Card>
          <CardContent className="px-5 py-5">
            <p className="mb-4 text-xs font-semibold uppercase tracking-wider text-stone-400">
              Category Breakdown
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-stone-200 text-left text-xs font-semibold uppercase tracking-wider text-stone-400">
                    <th className="pb-3 pr-4">Category</th>
                    <th className="pb-3 pr-4 text-right">Amount</th>
                    <th className="pb-3 pr-4 text-right">Items</th>
                    <th className="pb-3 pr-4 text-right">% of Spending</th>
                    <th className="pb-3 pr-4 text-right">% of Income</th>
                    <th className="pb-3">Spending Share</th>
                  </tr>
                </thead>
                <tbody>
                  {byCategory.map((cat) => (
                    <tr key={cat.category} className="border-b border-stone-100">
                      <td className="py-3 pr-4">
                        <div className="flex items-center gap-2">
                          <div
                            className="h-2.5 w-2.5 rounded-full"
                            style={{ backgroundColor: getColor(cat.category) }}
                          />
                          <span className="font-medium text-stone-800">{cat.category}</span>
                        </div>
                      </td>
                      <td className="py-3 pr-4 text-right font-medium text-stone-900">
                        {formatCurrency(cat.total)}
                      </td>
                      <td className="py-3 pr-4 text-right text-stone-500">{cat.count}</td>
                      <td className="py-3 pr-4 text-right text-stone-500">{formatShare(cat.percentage)}</td>
                      <td className="py-3 pr-4 text-right text-stone-500">{formatShare(cat.incomePercentage)}</td>
                      <td className="py-3">
                        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-stone-100">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `clamp(0%, ${cat.percentage ?? 0}%, 100%)`,
                              backgroundColor: getColor(cat.category),
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="font-semibold text-stone-900">
                    <td className="pt-3 pr-4">Total</td>
                    <td className="pt-3 pr-4 text-right">{formatCurrency(summary.spending)}</td>
                    <td className="pt-3 pr-4 text-right">{summary.costCount}</td>
                    <td className="pt-3 pr-4 text-right">{summary.spending > 0 ? '100%' : '—'}</td>
                    <td className="pt-3 pr-4 text-right">{formatShare(summary.spendingRate)}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          </CardContent>
        </Card>

        {/* Transaction Summary */}
        <Card>
          <CardContent className="px-5 py-5">
            <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-stone-400">
              Transaction Summary
            </p>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              {Object.entries(summary.txCounts).map(([type, count]) => (
                <div key={type} className="rounded-xl bg-stone-50 px-4 py-3">
                  <p className="text-xs font-medium capitalize text-stone-500">{type}</p>
                  <p className="mt-1 text-lg font-semibold text-stone-800">{count}</p>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>

      <ReportChat year={year} month={month} monthName={monthName} />
    </PageLayout>
  );
}

// -------------------------
// Summary Card Component
// -------------------------
function SummaryCard({
  label,
  value,
  change,
  highlight = 'neutral',
  invertTrend = false,
}: {
  label: string;
  value: number | string;
  change?: number | null;
  highlight?: 'green' | 'red' | 'neutral';
  invertTrend?: boolean;
}) {
  const highlightClass =
    highlight === 'green'
      ? 'text-emerald-700'
      : highlight === 'red'
        ? 'text-rose-700'
        : 'text-stone-900';

  const trendVal = invertTrend && change != null ? -change : change;
  const TrendIcon =
    trendVal == null ? Minus : trendVal > 0 ? TrendingUp : trendVal < 0 ? TrendingDown : Minus;
  const trendColor =
    trendVal == null ? 'text-stone-400' : trendVal > 0 ? 'text-emerald-600' : trendVal < 0 ? 'text-rose-500' : 'text-stone-400';

  return (
    <Card className="transition-shadow hover:shadow-md">
      <CardContent className="px-5 py-5">
        <p className="mb-1 text-xs font-medium uppercase tracking-wider text-stone-400">{label}</p>
        <p className={cn('text-2xl font-semibold', highlightClass)}>
          {typeof value === 'number' ? formatCurrency(value) : value}
        </p>
        {change != null && (
          <div className={cn('mt-2 flex items-center gap-1 text-xs', trendColor)}>
            <TrendIcon size={12} />
            <span>{change >= 0 ? '+' : ''}{change.toFixed(1)}% vs prev month</span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
