import { useState, type FormEvent } from 'react';
import { apiErrorMessage } from '@/api/client';
import { changeKeyProtection } from '@/api/settings';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRefreshKeyStatus } from '@/hooks/useApiKeys';

interface Props {
  action: 'encrypt' | 'unlock' | 'decrypt';
  button: string;
}

/** The password stays in these fields only, and they are cleared once it is accepted. */
export function PasswordForm({ action, button }: Props) {
  const refresh = useRefreshKeyStatus();
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isNew = action === 'encrypt';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isNew && password !== repeat) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await changeKeyProtection(action, password);
      setPassword('');
      setRepeat('');
      await refresh();
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const field = (id: string, label: string, value: string, set: (v: string) => void) => (
    <div className="min-w-40 flex-1">
      <Label htmlFor={id} className="mb-1 text-xs">{label}</Label>
      <Input id={id} type="password" autoComplete="new-password" value={value} onChange={(e) => set(e.target.value)} disabled={busy} />
    </div>
  );

  return (
    <form onSubmit={submit} className="mt-2">
      <div className="flex flex-wrap items-end gap-2">
        {field(`keys-${action}-password`, 'Password for the API keys', password, setPassword)}
        {isNew && field(`keys-${action}-repeat`, 'Repeat the password', repeat, setRepeat)}
        <Button type="submit" variant="outline" disabled={busy || !password || (isNew && !repeat)}>
          {busy ? 'Working...' : button}
        </Button>
      </div>
      {error && <p role="alert" className="mt-1 text-xs text-rose-700">{error}</p>}
    </form>
  );
}
