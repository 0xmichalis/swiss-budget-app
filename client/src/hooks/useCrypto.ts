import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  fetchWallets,
  addWallet,
  deleteWallet,
  syncWallet,
  syncAllWallets,
  fetchPortfolio,
  fetchWalletPositions,
  fetchKraken,
  syncKraken,
  deleteKraken,
  type AddWalletPayload,
} from '@/api/crypto';

export function useCryptoWallets() {
  return useQuery({
    queryKey: ['crypto', 'wallets'],
    queryFn: fetchWallets,
  });
}

export function useCryptoPortfolio() {
  return useQuery({
    queryKey: ['crypto', 'portfolio'],
    queryFn: fetchPortfolio,
  });
}

export function useWalletPositions(walletId: number | null) {
  return useQuery({
    queryKey: ['crypto', 'positions', walletId],
    queryFn: () => fetchWalletPositions(walletId!),
    enabled: walletId !== null,
  });
}

export function useAddWallet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: AddWalletPayload) => addWallet(payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['crypto'] });
      qc.invalidateQueries({ queryKey: ['networth'] });
    },
  });
}

export function useDeleteWallet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => deleteWallet(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['crypto'] });
      qc.invalidateQueries({ queryKey: ['networth'] });
    },
  });
}

export function useSyncWallet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => syncWallet(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['crypto'] });
      qc.invalidateQueries({ queryKey: ['networth'] });
    },
  });
}

export function useSyncAllWallets() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: syncAllWallets,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['crypto'] });
      qc.invalidateQueries({ queryKey: ['networth'] });
    },
  });
}

export function useKraken() {
  return useQuery({
    queryKey: ['crypto', 'kraken'],
    queryFn: fetchKraken,
  });
}

function useKrakenMutation<T>(mutationFn: () => Promise<T>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['crypto'] });
      qc.invalidateQueries({ queryKey: ['networth'] });
      qc.invalidateQueries({ queryKey: ['data-quality', 'freshness'] });
    },
  });
}

export const useSyncKraken = () => useKrakenMutation(syncKraken);
export const useDeleteKraken = () => useKrakenMutation(deleteKraken);
