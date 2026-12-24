import { PasswordForm } from './PasswordForm';

/** Turn encryption of the stored keys on or off. */
export function KeyProtection({ encrypted }: { encrypted: boolean }) {
  return (
    <div className="mt-6">
      <h2 className="mb-1 text-sm font-semibold text-stone-700">{encrypted ? 'Keys are encrypted' : 'Encrypt with a password'}</h2>
      <p className="text-xs text-stone-500">
        {encrypted
          ? 'The app asks for the password after every restart. Enter it here to store the keys unencrypted again.'
          : 'Keys are stored unencrypted. With a password of at least 12 characters, they are encrypted and the app asks for it after every restart. A forgotten password cannot be reset: you would have to enter the keys again. Scripts cannot use encrypted keys.'}
      </p>
      <PasswordForm action={encrypted ? 'decrypt' : 'encrypt'} button={encrypted ? 'Turn off encryption' : 'Encrypt keys'} />
    </div>
  );
}
