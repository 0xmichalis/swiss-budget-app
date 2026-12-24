import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { Committee, CommitteeHolding } from '@/api/committee';
import { useRateHolding } from '@/hooks/useCommittee';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';

interface Props {
  holding: CommitteeHolding;
  committee: Committee;
  onClose: () => void;
}

function errorMessage(error: unknown): string {
  const fromServer = (error as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message;
  return fromServer ?? 'The rating did not finish. Check the server and try again.';
}

/** Says what is sent and what it costs before any model call is made. */
export function RateDialog({ holding, committee, onClose }: Props) {
  const [notes, setNotes] = useState(holding.verdict?.notes ?? '');
  const rate = useRateHolding();

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !rate.isPending) onClose(); }}>
      <DialogContent className="sm:max-w-lg" showCloseButton={!rate.isPending}>
        <DialogHeader>
          <DialogTitle>Rate {holding.name}</DialogTitle>
          <DialogDescription>
            Makes {committee.callsPerRating} calls to {committee.model}, {committee.provider === 'chatgpt' ? 'counted towards your ChatGPT plan' : 'billed to your Anthropic API key'}. Sends the
            holding's name, ISIN, ticker, type, price and share of your portfolio, your notes and your policy. No amounts
            or other holdings.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="committee-notes">Notes for the committee (optional)</Label>
          <textarea
            id="committee-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={10_000}
            rows={7}
            disabled={rate.isPending}
            placeholder="Recent results, fund costs, why you own it"
            className="w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-stone-500"
          />
          <p className="text-xs text-stone-500">The committee cannot look anything up. Without facts here, expect it to take no view.</p>
        </div>
        {rate.isError && <p role="alert" className="text-sm text-rose-700">{errorMessage(rate.error)}</p>}
        {rate.isPending && <p role="status" className="text-sm text-stone-600">Rating. This can take a few minutes.</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={rate.isPending}>Cancel</Button>
          <Button variant="sage" disabled={rate.isPending} onClick={() => rate.mutate({ key: holding.key, notes }, { onSuccess: onClose })}>
            {rate.isPending && <Loader2 className="size-4 animate-spin" />}
            Rate with {committee.callsPerRating} calls
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
