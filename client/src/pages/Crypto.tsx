import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { AlertTriangle, Plus, Trash2, RefreshCw, Wallet, ExternalLink, ChevronDown, ChevronUp } from 'lucide-react';
import { PageLayout } from '@/components/layout/PageLayout';
import {
  useCryptoWallets,
  useCryptoPortfolio,
  useAddWallet,
  useDeleteWallet,
  useSyncWallet,
  useWalletPositions,
  useKraken,
  useSyncKraken,
  useDeleteKraken,
} from '@/hooks/useCrypto';
import { useApiKeys } from '@/hooks/useApiKeys';
import { formatCurrency } from '@/utils/formatCurrency';
import { formatDate } from '@/utils/formatDate';
import { cn } from '@/utils/cn';
import { apiErrorMessage } from '@/api/client';
import { fetchSettings } from '@/api/settings';
import { isBitcoinKey, type CryptoWallet, type KrakenData, type ZerionPortfolioData, type TokenPosition } from '@/api/crypto';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Separator } from '@/components/ui/separator';

// ---- Schema ----
const addWalletSchema = z.object({
  address: z.string().trim().min(10, 'Enter a valid wallet address or Bitcoin key'),
  label: z.string().optional(),
});

type AddWalletFormValues = z.infer<typeof addWalletSchema>;

// ---- Add Wallet Form ----
function AddWalletForm({ open, onClose }: { open: boolean; onClose: () => void }) {
  const addMutation = useAddWallet();
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<AddWalletFormValues>({
    resolver: zodResolver(addWalletSchema),
  });

  function close() {
    reset();
    addMutation.reset();
    onClose();
  }

  function onSubmit(data: AddWalletFormValues) {
    addMutation.mutate(data, { onSuccess: close });
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && close()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add Wallet</DialogTitle>
          <DialogDescription>
            Enter an EVM or Solana address, tracked on all chains via Zerion, or the extended public key of a
            Bitcoin account.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="wallet-address">Address or Bitcoin key</Label>
            <Input
              {...register('address')}
              id="wallet-address"
              className="font-mono"
              placeholder="0x..., Solana address, xpub..., ypub... or zpub..."
              autoComplete="off"
              spellCheck={false}
            />
            <p className="text-xs text-stone-500">
              For Bitcoin, add one key per account. Never enter a private key or recovery phrase.
            </p>
            {errors.address && (
              <p className="text-xs text-rose-500">{errors.address.message}</p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label>Label (optional)</Label>
            <Input
              {...register('label')}
              placeholder="e.g. Main Wallet, DeFi"
            />
          </div>

          {addMutation.isError && (
            <p role="alert" className="text-sm text-rose-600">{apiErrorMessage(addMutation.error)}</p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={addMutation.isPending}
            >
              {addMutation.isPending ? 'Adding...' : 'Add Wallet'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---- Position Type Labels ----
const positionTypeLabels: Record<string, string> = {
  wallet: 'Wallet',
  deposited: 'Deposited',
  staked: 'Staked',
  locked: 'Locked',
  reward: 'Reward',
  borrowed: 'Borrowed',
};

// ---- Token Row ----
function TokenRow({ position }: { position: TokenPosition }) {
  return (
    <div className="flex items-center gap-3 py-2.5">
      {position.iconUrl ? (
        <img
          src={position.iconUrl}
          alt={position.symbol}
          className="size-7 rounded-full"
          onError={(e) => {
            (e.target as HTMLImageElement).style.display = 'none';
          }}
        />
      ) : (
        <div className="flex size-7 items-center justify-center rounded-full bg-stone-100 text-[10px] font-bold text-stone-500">
          {position.symbol.slice(0, 2)}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="text-sm font-medium text-stone-900 truncate">{position.name}</p>
          {position.positionType !== 'wallet' && (
            <span className="shrink-0 rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium text-stone-500">
              {positionTypeLabels[position.positionType] ?? position.positionType}
            </span>
          )}
        </div>
        <p className="text-xs text-stone-500">
          {position.quantity < 0.01
            ? position.quantity.toExponential(2)
            : position.quantity.toLocaleString('de-CH', { maximumFractionDigits: 4 })}
          {' '}{position.symbol}
        </p>
      </div>
      <div className="text-right">
        <p className="text-sm font-medium text-stone-900">
          {position.valueChf != null ? formatCurrency(position.valueChf) : '—'}
        </p>
        {position.priceChf != null && (
          <p className="text-xs text-stone-500">
            {formatCurrency(position.priceChf)}
          </p>
        )}
      </div>
    </div>
  );
}

// ---- Wallet Card ----
function WalletCard({ wallet }: { wallet: CryptoWallet }) {
  const deleteMutation = useDeleteWallet();
  const syncMutation = useSyncWallet();
  const [portfolioData, setPortfolioData] = useState<ZerionPortfolioData | null>(null);
  const [showPositions, setShowPositions] = useState(false);
  const { data: positions, isLoading: positionsLoading, error: positionsError } = useWalletPositions(
    showPositions ? wallet.id : null,
  );

  function handleSync() {
    syncMutation.mutate(wallet.id, { onSuccess: (result) => setPortfolioData(result.portfolio) });
  }

  const shortAddress =
    wallet.address.length > 16
      ? `${wallet.address.slice(0, 8)}...${wallet.address.slice(-6)}`
      : wallet.address;

  return (
    <Card>
      <CardContent className="p-6">
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-3">
            <div className="flex size-9 items-center justify-center rounded-lg bg-stone-100">
              <Wallet className="size-4 text-stone-500" />
            </div>
            <div>
              {wallet.label && (
                <p className="text-sm font-semibold text-stone-900">{wallet.label}</p>
              )}
              <p className="font-mono text-xs text-stone-500">{shortAddress}</p>
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => deleteMutation.mutate(wallet.id)}
            disabled={deleteMutation.isPending}
            className="text-stone-400 hover:text-rose-500"
          >
            <Trash2 className="size-4" />
          </Button>
        </div>

        <p className="mt-4 text-2xl font-bold text-stone-900">
          {formatCurrency(wallet.totalValueChf ?? 0)}
        </p>

        {/* Show daily change after sync */}
        {portfolioData && (
          <p className={cn(
            'mt-1 text-sm font-medium',
            portfolioData.change1dPercent >= 0 ? 'text-emerald-600' : 'text-rose-600',
          )}>
            {portfolioData.change1dPercent >= 0 ? '+' : ''}
            {formatCurrency(portfolioData.change1dChf)} ({portfolioData.change1dPercent >= 0 ? '+' : ''}{portfolioData.change1dPercent.toFixed(2)}%) today
          </p>
        )}

        {wallet.lastSynced && (
          <p className="mt-2 text-xs text-stone-400">
            Last synced: {formatDate(wallet.lastSynced.split('T')[0])}
          </p>
        )}

        {/* Distribution breakdown after sync */}
        {portfolioData && portfolioData.totalValueChf > 0 && (
          <>
            <Separator className="my-3" />
            <div className="grid grid-cols-3 gap-3">
              {portfolioData.distributionByType.wallet > 0 && (
                <div>
                  <p className="text-xs text-stone-500">Wallet</p>
                  <p className="text-sm font-medium text-stone-800">
                    {formatCurrency(portfolioData.distributionByType.wallet)}
                  </p>
                </div>
              )}
              {portfolioData.distributionByType.deposited > 0 && (
                <div>
                  <p className="text-xs text-stone-500">Deposited</p>
                  <p className="text-sm font-medium text-stone-800">
                    {formatCurrency(portfolioData.distributionByType.deposited)}
                  </p>
                </div>
              )}
              {portfolioData.distributionByType.staked > 0 && (
                <div>
                  <p className="text-xs text-stone-500">Staked</p>
                  <p className="text-sm font-medium text-stone-800">
                    {formatCurrency(portfolioData.distributionByType.staked)}
                  </p>
                </div>
              )}
            </div>
          </>
        )}

        <div className="mt-4 flex gap-2">
          <Button
            variant="outline"
            className="flex-1"
            onClick={handleSync}
            disabled={syncMutation.isPending}
          >
            <RefreshCw className={cn('size-3.5', syncMutation.isPending && 'animate-spin')} />
            {syncMutation.isPending ? 'Syncing...' : 'Sync'}
          </Button>
          <Button
            variant="outline"
            onClick={() => setShowPositions(!showPositions)}
          >
            {showPositions ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            Holdings
          </Button>
          {!isBitcoinKey(wallet.address) && (
            <Button variant="outline" asChild>
              <a
                href={`https://app.zerion.io/${wallet.address}/overview`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink className="size-3.5" />
                Zerion
              </a>
            </Button>
          )}
        </div>

        {syncMutation.isError && (
          <p role="alert" className="mt-3 text-sm text-rose-600">{apiErrorMessage(syncMutation.error)}</p>
        )}

        {/* Token positions breakdown */}
        {showPositions && (
          <>
            <Separator className="my-4" />
            {positionsLoading ? (
              <div className="flex flex-col gap-3 py-2">
                {[1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-10 rounded-lg" />
                ))}
              </div>
            ) : positionsError ? (
              <p role="alert" className="py-4 text-center text-sm text-rose-600">{apiErrorMessage(positionsError)}</p>
            ) : positions && positions.length > 0 ? (
              <div className="divide-y divide-stone-50">
                {[...positions]
                  .filter((pos) => (pos.valueChf ?? 0) > 0)
                  .sort((a, b) => (b.valueChf ?? 0) - (a.valueChf ?? 0))
                  .map((pos, idx) => (
                    <TokenRow key={`${pos.symbol}-${pos.positionType}-${idx}`} position={pos} />
                  ))}
              </div>
            ) : (
              <p className="py-4 text-center text-sm text-stone-400">No positions found</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

// ---- Kraken Card ----
function KrakenCard({ kraken }: { kraken: KrakenData }) {
  const locked = useApiKeys().data?.protection === 'locked';
  const syncMutation = useSyncKraken();
  const deleteMutation = useDeleteKraken();
  const error = syncMutation.error ?? deleteMutation.error;
  const total = (kind: 'crypto' | 'cash') =>
    kraken.balances.reduce((sum, b) => sum + (b.kind === kind ? b.valueChf ?? 0 : 0), 0);
  const unpriced = kraken.balances.filter((b) => b.valueChf === null);
  // Unpriced balances first: they are the ones that need attention.
  const sorted = [...kraken.balances].sort((a, b) => (b.valueChf ?? Number.MAX_VALUE) - (a.valueChf ?? Number.MAX_VALUE));

  return (
    <Card>
      <CardContent className="p-6">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-sm font-semibold text-stone-900">Kraken</p>
            <p className="text-xs text-stone-500">
              {kraken.lastSynced ? `Last synced: ${formatDate(kraken.lastSynced.split('T')[0])}` : 'Not synced yet'}
            </p>
          </div>
          {kraken.lastSynced && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Remove Kraken balances"
              onClick={() => deleteMutation.mutate()}
              disabled={deleteMutation.isPending || syncMutation.isPending}
              className="text-stone-400 hover:text-rose-500"
            >
              <Trash2 className="size-4" />
            </Button>
          )}
        </div>

        <p className="mt-4 text-2xl font-bold text-stone-900">{formatCurrency(total('crypto'))}</p>
        <p className="mt-1 text-sm text-stone-500">plus {formatCurrency(total('cash'))} in fiat, counted as cash</p>

        {unpriced.length > 0 && (
          <p className="mt-3 flex items-center gap-1.5 text-sm text-amber-700">
            <AlertTriangle className="size-4 shrink-0" />
            No price for {unpriced.map((b) => b.asset).join(', ')}. The totals leave {unpriced.length === 1 ? 'it' : 'them'} out.
          </p>
        )}

        <Button
          variant="outline"
          className="mt-4 w-full"
          onClick={() => syncMutation.mutate()}
          disabled={!kraken.configured || syncMutation.isPending || deleteMutation.isPending}
        >
          <RefreshCw className={cn('size-3.5', syncMutation.isPending && 'animate-spin')} />
          {syncMutation.isPending ? 'Syncing...' : 'Sync'}
        </Button>

        {!kraken.configured && !locked && (
          <p className="mt-3 text-sm text-stone-500">
            The API key is no longer set, so these balances stay as they are until you remove them.
          </p>
        )}
        {error && <p role="alert" className="mt-3 text-sm text-rose-600">{apiErrorMessage(error)}</p>}

        {sorted.length > 0 && (
          <>
            <Separator className="my-4" />
            <div className="divide-y divide-stone-50">
              {sorted.map((b) => (
                <div key={b.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div>
                    <p className="text-sm font-medium text-stone-900">
                      {b.symbol}
                      {b.asset.includes('.') && <span className="ml-1.5 text-xs font-normal text-stone-400">{b.asset}</span>}
                    </p>
                    <p className="text-xs text-stone-500">
                      {b.quantity.toLocaleString('de-CH', { maximumFractionDigits: 8 })} {b.symbol}
                    </p>
                  </div>
                  <p className={cn('text-sm font-medium', b.valueChf === null ? 'text-amber-700' : 'text-stone-900')}>
                    {b.valueChf === null ? 'Unpriced' : formatCurrency(b.valueChf)}
                  </p>
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

// ---- Main Page ----
export default function Crypto() {
  const { data: wallets = [], isLoading } = useCryptoWallets();
  const { data: portfolio } = useCryptoPortfolio();
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: fetchSettings });
  const { data: kraken } = useKraken();
  const showKraken = kraken && (kraken.configured || kraken.lastSynced);
  const locked = useApiKeys().data?.protection === 'locked';
  const [showAdd, setShowAdd] = useState(false);

  return (
    <PageLayout
      title="Crypto"
      description="Track wallets via Zerion, Bitcoin accounts by public key and your Kraken balances"
      actions={
        <Button onClick={() => setShowAdd(true)}>
          <Plus className="size-4" />
          Add Wallet
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        {settings?.features.zerionEnabled === false && !locked && (
          <Alert className="border-amber-200 bg-amber-50 text-amber-900">
            <AlertTriangle />
            <AlertTitle>Zerion API key not set</AlertTitle>
            <AlertDescription className="text-amber-800">
              <p>Only Bitcoin keys can sync without it. See API Keys in <Link to="/settings">Settings</Link> to add it.</p>
            </AlertDescription>
          </Alert>
        )}

        {/* Portfolio summary */}
        <Card>
          <CardContent className="p-6">
            <div className="flex items-start justify-between">
              <div>
                <p className="text-xs font-medium uppercase tracking-wider text-stone-400">
                  Total Crypto Portfolio
                </p>
                <p className="mt-1.5 text-3xl font-bold text-stone-900">
                  {formatCurrency(portfolio?.totalValueChf ?? 0)}
                </p>
                <p className="mt-1 text-sm text-stone-500">
                  {portfolio?.walletCount ?? 0} wallet(s) tracked{showKraken && ', plus Kraken'}
                </p>
              </div>
              <Wallet className="size-8 text-stone-300" />
            </div>
          </CardContent>
        </Card>

        {showKraken && <KrakenCard kraken={kraken} />}

        {/* Wallet cards */}
        {isLoading ? (
          <div className="grid gap-4 sm:grid-cols-2">
            {[1, 2].map((i) => (
              <Skeleton key={i} className="h-48 rounded-xl" />
            ))}
          </div>
        ) : wallets.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center p-16 text-center">
              <Wallet className="size-10 text-stone-300" />
              <p className="mt-3 text-stone-600 font-medium">No wallets connected</p>
              <p className="mt-1 text-sm text-stone-400">
                Add a wallet address or a Bitcoin account&apos;s extended public key.
              </p>
              <Button
                onClick={() => setShowAdd(true)}
                className="mt-5"
              >
                Add Wallet
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            {wallets.map((wallet) => (
              <WalletCard key={wallet.id} wallet={wallet} />
            ))}
          </div>
        )}

        <AddWalletForm open={showAdd} onClose={() => setShowAdd(false)} />
      </div>
    </PageLayout>
  );
}
