import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PageLayout } from '@/components/layout/PageLayout';
import { listReportSnapshots, saveReportSnapshot } from '@/api/archive';
import { fetchReport, type ReportSummary } from '@/api/reports';
import { formatShare } from '@/utils/formatCurrency';
import { useDateContext, MONTH_NAMES } from '@/contexts/DateContext';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

export default function ReportArchive() {
  const { year, month } = useDateContext();
  const queryClient = useQueryClient();
  const { data: snapshots = [] } = useQuery({ queryKey: ['report-archive'], queryFn: listReportSnapshots });
  const saveMutation = useMutation({
    mutationFn: async () => {
      const report = await fetchReport(year, month);
      return saveReportSnapshot({
        year,
        month,
        title: `${MONTH_NAMES[month - 1]} ${year} Report`,
        summary: report.summary,
        report,
      });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['report-archive'] }),
  });

  return (
    <PageLayout
      title="Report Archive"
      description="Saved monthly report snapshots"
      actions={<Button onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending}>Archive current month</Button>}
    >
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {snapshots.map((snapshot) => {
          const summary = JSON.parse(snapshot.summaryJson) as Partial<ReportSummary>;
          // Older snapshots stored zero as the savings rate in months without income.
          const savingsRate = (summary.income ?? 0) > 0 ? summary.savingsRate : null;
          return (
            <Card key={snapshot.id}>
              <CardHeader>
                <div className="flex items-start justify-between gap-3">
                  <CardTitle>{snapshot.title}</CardTitle>
                  <Badge variant="outline">{snapshot.createdAt?.slice(0, 10)}</Badge>
                </div>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 gap-3 text-sm">
                  <div><p className="text-stone-400">Income</p><p className="font-semibold">CHF {(summary.income ?? 0).toLocaleString('de-CH')}</p></div>
                  <div><p className="text-stone-400">Spending</p><p className="font-semibold">CHF {(summary.spending ?? 0).toLocaleString('de-CH')}</p></div>
                  <div><p className="text-stone-400">Saved</p><p className="font-semibold">CHF {(summary.saved ?? 0).toLocaleString('de-CH')}</p></div>
                  <div><p className="text-stone-400">Savings Rate</p><p className="font-semibold">{formatShare(savingsRate)}</p></div>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </PageLayout>
  );
}
