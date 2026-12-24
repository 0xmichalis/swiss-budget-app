import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown } from 'lucide-react';
import type { Committee as CommitteeData, CommitteeHolding } from '@/api/committee';
import { useApiKeys } from '@/hooks/useApiKeys';
import { useCommittee } from '@/hooks/useCommittee';
import { ActionBadge } from '@/components/committee/ActionBadge';
import { RateDialog } from '@/components/committee/RateDialog';
import { VerdictDetails } from '@/components/committee/VerdictDetails';
import { PageLayout } from '@/components/layout/PageLayout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/utils/cn';
import { formatDate } from '@/utils/formatDate';

export default function Committee() {
  const { data, isLoading, isError } = useCommittee();
  const locked = useApiKeys().data?.protection === 'locked';
  const [rating, setRating] = useState<CommitteeHolding | null>(null);

  return (
    <PageLayout
      title="Committee"
      description="Four AI roles rate a holding from different angles, then a chair weighs their answers. Research suggestions, not financial advice."
    >
      {isLoading && <Skeleton className="h-64 w-full rounded-xl" />}
      {isError && <p role="alert" className="text-sm text-rose-700">Could not load the committee.</p>}
      {data && (
        <>
          {!data.enabled && (data.provider === 'chatgpt' || !locked) && (
            <Card>
              <CardContent className="p-5 text-sm text-stone-600">
                {data.provider === 'chatgpt' ? (
                  <>The committee is off because the app is not signed in to ChatGPT. <Link to="/settings" className="underline">Settings</Link> has the sign-in command.</>
                ) : (
                  <>
                    The committee is off. To turn it on, add an Anthropic key under API Keys in{' '}
                    <Link to="/settings" className="underline">Settings</Link>. Ratings are billed to that key. To use a ChatGPT
                    plan instead, choose it there.
                  </>
                )}
              </CardContent>
            </Card>
          )}
          {data.holdings.length === 0 && (
            <Card>
              <CardContent className="p-5 text-sm text-stone-600">No holdings yet. Import a broker or VIAC statement first.</CardContent>
            </Card>
          )}
          {data.holdings.map((h) => <HoldingCard key={h.key} holding={h} committee={data} onRate={() => setRating(h)} />)}
          {rating && <RateDialog holding={rating} committee={data} onClose={() => setRating(null)} />}
        </>
      )}
    </PageLayout>
  );
}

function HoldingCard({ holding, committee, onRate }: { holding: CommitteeHolding; committee: CommitteeData; onRate: () => void }) {
  const [open, setOpen] = useState(false);
  const { verdict, weightPct } = holding;
  const max = committee.policy.maxPositionPct;

  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-medium text-stone-900">{holding.name}</h2>
            <p className="text-sm text-stone-500">
              {[holding.ticker, weightPct !== null && `${weightPct.toFixed(1)}% of holdings`, verdict && `rated ${formatDate(verdict.ratedAt)}`]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {max !== null && weightPct !== null && weightPct > max && (
              <Badge variant="outline" className="border-amber-300 text-amber-800">Above your {max}% limit</Badge>
            )}
            {verdict?.outdated && <Badge variant="outline" className="border-amber-300 text-amber-800">Outdated</Badge>}
            {verdict?.disputed && <Badge variant="outline" className="border-amber-300 text-amber-800">Roles disagree</Badge>}
            {verdict && <ActionBadge action={verdict.action} />}
            {verdict && (
              <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
                Details
                <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} aria-hidden />
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={!committee.enabled} onClick={onRate}>
              {verdict ? 'Rate again' : 'Rate'}
            </Button>
          </div>
        </div>
        {open && verdict && <VerdictDetails verdict={verdict} />}
      </CardContent>
    </Card>
  );
}
