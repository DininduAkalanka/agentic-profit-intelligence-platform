'use client';
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';

// Sign-in and sign-up, in preview: accounts open with the pilot, so nothing typed here is sent or stored anywhere.
// The forms still check what was typed, so they can be tried as they will work.
type Field = { name: string; label: string; type?: 'text' | 'email' | 'password'; autoComplete: string; hint?: string;
  check: (value: string) => string | null };

const email = (value: string) => !value.trim() ? 'Enter your email address.'
  : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) ? null : 'Enter an email address like name@example.com.';
const required = (what: string, most = 120) => (value: string) => !value.trim() ? 'Enter ' + what + '.'
  : value.trim().length > most ? 'Use ' + most + ' characters or fewer.' : null;

export const signInFields: Field[] = [
  { name: 'email', label: 'Email', type: 'email', autoComplete: 'username', check: email },
  { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password', check: required('your password', 256) },
];
export const signUpFields: Field[] = [
  { name: 'business', label: 'Business name', autoComplete: 'organization', check: required('your business name') },
  { name: 'name', label: 'Your name', autoComplete: 'name', check: required('your name') },
  { name: 'email', label: 'Work email', type: 'email', autoComplete: 'email', check: email },
  { name: 'password', label: 'Password', type: 'password', autoComplete: 'new-password', hint: 'At least 12 characters. A short sentence is easy to remember.',
    check: value => value.length < 12 ? 'Use at least 12 characters.' : value.length > 256 ? 'Use 256 characters or fewer.' : null },
];

function Input({ field, error, onBlur }: { field: Field; error: string | null; onBlur: (name: string, value: string) => void }) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const password = field.type === 'password';
  const described = [field.hint ? id + '-hint' : '', error ? id + '-error' : ''].filter(Boolean).join(' ') || undefined;
  return (
    <div className="account-field">
      <label htmlFor={id}>{field.label}</label>
      {field.hint && <p id={id + '-hint'} className="account-hint">{field.hint}</p>}
      <div className="account-input">
        <input id={id} name={field.name} type={password && !shown ? 'password' : field.type === 'email' ? 'email' : 'text'}
          autoComplete={field.autoComplete} spellCheck={false} aria-invalid={error ? true : undefined} aria-describedby={described}
          onBlur={event => {
            // Going to the submit button checks every field anyway. Checking here first would add a message that moves
            // the button away from under the pointer, and the click would be lost.
            if ((event.relatedTarget as HTMLButtonElement | null)?.type !== 'submit') onBlur(field.name, event.currentTarget.value);
          }} />
        {password && <button type="button" className="account-show" aria-pressed={shown} onClick={() => setShown(value => !value)}>
          {shown ? 'Hide' : 'Show'}<span className="site-sr"> password</span></button>}
      </div>
      {error && <p id={id + '-error'} className="account-error">{error}</p>}
    </div>
  );
}

export function AccountForm({ fields, action, extra, done }: { fields: Field[]; action: string; extra?: ReactNode; done: string }) {
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [finished, setFinished] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const status = useRef<HTMLDivElement>(null);
  // A field is checked once the person leaves it, and all of them when the form is sent.
  const blur = (name: string, value: string) => {
    if (!value && errors[name] === undefined) return;
    setErrors(current => ({ ...current, [name]: fields.find(field => field.name === name)!.check(value) }));
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const found = Object.fromEntries(fields.map(field => [field.name, field.check(String(data.get(field.name) ?? ''))]));
    setErrors(found);
    const first = fields.find(field => found[field.name]);
    if (first) {
      setFinished(false);
      form.current?.querySelector<HTMLInputElement>(`[name="${first.name}"]`)?.focus();
      return;
    }
    // Nothing leaves the page. The password is cleared straight away.
    for (const input of form.current?.querySelectorAll<HTMLInputElement>('input[type="password"], input[name="password"]') ?? []) input.value = '';
    setFinished(true);
    requestAnimationFrame(() => status.current?.focus());
  };
  return (
    <form ref={form} className="account-form" noValidate onSubmit={submit}>
      {fields.map(field => <Input key={field.name} field={field} error={errors[field.name] ?? null} onBlur={blur} />)}
      {extra}
      <button type="submit" className="site-button account-submit">{action}</button>
      {finished && (
        <div ref={status} className="account-done" role="status" tabIndex={-1}>
          <p><strong>{done}</strong></p>
          <p>Accounts open when the private pilot starts. Nothing you entered was sent or saved.</p>
          <a className="site-link" href="/pilot">Read about the pilot</a>
        </div>
      )}
    </form>
  );
}

export function ResetHelp() {
  const [open, setOpen] = useState(false);
  return (
    <div className="account-reset">
      <button type="button" className="account-text-button" aria-expanded={open} onClick={() => setOpen(value => !value)}>Forgot your password?</button>
      {open && <p className="account-hint">Password reset by email opens with the pilot, together with accounts.</p>}
    </div>
  );
}
