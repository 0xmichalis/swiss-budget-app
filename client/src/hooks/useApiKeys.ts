import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchApiKeys } from '@/api/settings';

/** Queries that show whether a service is configured. */
const AFFECTED = ['api-keys', 'settings', 'saxo', 'committee', 'crypto', 'ibkr'];

export function useApiKeys() {
  // A server restart locks encrypted keys while the page stays open.
  return useQuery({ queryKey: ['api-keys'], queryFn: fetchApiKeys, refetchOnWindowFocus: 'always' });
}

export function useRefreshKeyStatus() {
  const queryClient = useQueryClient();
  return () => Promise.all(AFFECTED.map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
}
