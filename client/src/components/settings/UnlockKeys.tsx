import { useApiKeys } from '@/hooks/useApiKeys';
import { PasswordForm } from './PasswordForm';

/** Shown on every page after a restart, until the encrypted API keys are unlocked. */
export function UnlockKeys() {
  const { data } = useApiKeys();
  if (data?.protection !== 'locked') return null;
  return (
    <section aria-label="Unlock API keys" className="mx-4 mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900 lg:mx-8">
      <h2 className="text-sm font-semibold">API keys are locked</h2>
      <p className="text-xs">Services that need a key stored in the app are off until you enter its password.</p>
      {data.blocked ? <p className="mt-2 text-xs">{data.blocked}</p> : <PasswordForm action="unlock" button="Unlock" />}
    </section>
  );
}
