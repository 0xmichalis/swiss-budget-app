import { readKeyFile } from './key-store.js';

/** Request objects may contain credentials in URLs, headers and bodies. Never serialize them. */
export function redactText(value: string): string {
  let text = value.replace(/([?&](?:api_?key|access_token|refresh_token|token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1[REDACTED]');
  for (const [name,secret] of [...Object.entries(process.env), ...Object.entries(readKeyFile().entries)]) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD)/i.test(name) && secret && secret.length >= 8) text = text.split(secret).join('[REDACTED]');
  }
  return text;
}
export function safeError(error: unknown) {
  const e = error as {name?:string;message?:string;code?:string;stack?:string;response?:{status?:number}} | null;
  // Axios stacks are just library frames; for everything else the stack is how a crash gets diagnosed.
  const stack = e?.stack && e?.name !== 'AxiosError' ? redactText(e.stack) : undefined;
  return { type:e?.name ?? 'Error', message:redactText(e?.message ?? String(error)), code:e?.code, status:e?.response?.status, stack };
}
