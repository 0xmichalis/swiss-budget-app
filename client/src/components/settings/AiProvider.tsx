import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchAiChoices, saveAiChoices } from '@/api/settings';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const PROVIDERS = [
  { id: 'anthropic', name: 'Anthropic API key' },
  { id: 'chatgpt', name: 'ChatGPT plan' },
];

export function AiProvider() {
  const queryClient = useQueryClient();
  const { data, isError } = useQuery({ queryKey: ['ai-choices'], queryFn: fetchAiChoices });
  const save = useMutation({
    mutationFn: saveAiChoices,
    onSuccess: (choices) => {
      queryClient.setQueryData(['ai-choices'], choices);
      // Both show the provider and model.
      return Promise.all(['committee', 'settings'].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
    },
  });
  // Keep a model that Codex no longer lists visible.
  const models = data && !data.models.some((m) => m.id === data.chatGptModel)
    ? [{ id: data.chatGptModel, name: data.chatGptModel }, ...data.models]
    : data?.models ?? [];

  return (
    <div>
      <h2 className="mb-1 text-sm font-semibold text-stone-700">Committee AI</h2>
      <p className="text-xs text-stone-500">
        Rating a holding sends its details to the provider you choose. Changes apply immediately.
      </p>
      {isError && <p role="alert" className="mt-3 text-sm text-rose-700">Could not load the AI settings. ai-settings.json next to the database may be damaged.</p>}
      {data && (
        <div className="mt-3 flex flex-col gap-4 rounded-lg border border-stone-200 bg-white px-4 py-3">
          <Choice
            id="committee-provider" label="Provider" variable="COMMITTEE_PROVIDER" options={PROVIDERS}
            value={data.committeeProvider} fixed={data.fixed.committeeProvider} disabled={save.isPending}
            onChange={(id) => save.mutate({ committeeProvider: id as typeof data.committeeProvider })}
          />
          {data.usesChatGpt && (
            <Choice
              id="chatgpt-model" label="ChatGPT model" variable="CHATGPT_MODEL" options={models}
              note="Also used by budget AI when that uses ChatGPT."
              value={data.chatGptModel} fixed={data.fixed.chatGptModel} disabled={save.isPending}
              onChange={(chatGptModel) => save.mutate({ chatGptModel })}
            />
          )}
          {data.usesChatGpt && !data.signedIn && (
            <div className="text-xs text-amber-800">
              <p>
                The app is not signed in to ChatGPT, or the Codex CLI is not installed. Run this in a terminal on the
                machine that runs the app, then reload this page:
              </p>
              <code className="mt-1 block rounded bg-stone-100 p-2 wrap-anywhere text-stone-800">{data.loginCommand}</code>
            </div>
          )}
          {save.isError && <p role="alert" className="text-xs text-rose-700">Could not save. Reload the page and try again.</p>}
        </div>
      )}
    </div>
  );
}

interface ChoiceProps {
  id: string;
  label: string;
  note?: string;
  variable: string;
  options: { id: string; name: string }[];
  value: string;
  fixed: boolean;
  disabled: boolean;
  onChange: (id: string) => void;
}

function Choice({ id, label, note, variable, options, value, fixed, disabled, onChange }: ChoiceProps) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id} className="text-sm text-stone-700">{label}</Label>
      {note && <p className="text-xs text-stone-500">{note}</p>}
      <Select value={value} onValueChange={onChange} disabled={fixed || disabled}>
        <SelectTrigger id={id} className="w-full max-w-xs"><SelectValue /></SelectTrigger>
        <SelectContent>
          {options.map((o) => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}
        </SelectContent>
      </Select>
      {fixed && <p className="text-xs text-stone-600">Set by the environment as <code>{variable}</code>. Change it there.</p>}
    </div>
  );
}
