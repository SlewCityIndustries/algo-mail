// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';

const cx = (...c: (string | false | null | undefined)[]): string => c.filter(Boolean).join(' ');

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'plain' | 'danger' | 'quiet'; small?: boolean; busy?: boolean };
export function Button({ kind = 'plain', small, busy, className, children, disabled, ...rest }: ButtonProps) {
  return (
    <button type="button" {...rest} disabled={disabled || busy} aria-busy={busy || undefined}
      className={cx('inline-flex items-center justify-center gap-2 rounded-lg font-semibold whitespace-nowrap transition-colors disabled:opacity-55 disabled:cursor-not-allowed',
        small ? 'px-2.5 py-1.5 text-sm' : 'px-4 py-2.5',
        kind === 'primary' && 'bg-post text-post-ink hover:opacity-90',
        kind === 'plain' && 'border border-line bg-card hover:bg-sunk',
        kind === 'danger' && 'border border-due/50 text-due hover:bg-due/10',
        kind === 'quiet' && 'text-soft hover:bg-sunk hover:text-ink', className)}>
      {busy ? 'Working…' : children}
    </button>
  );
}

const control = 'w-full rounded-lg border border-line bg-card px-3 py-2 text-ink placeholder:text-soft/70 focus:border-post';
interface FieldProps { label: ReactNode; hint?: ReactNode }
function Field({ label, hint, id, children }: FieldProps & { id: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm font-semibold">{label}</label>
      {children}
      {hint && <p id={`${id}-hint`} className="text-sm text-soft">{hint}</p>}
    </div>
  );
}
export function Input({ label, hint, className, ...rest }: FieldProps & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return <Field {...{ label, hint, id }}><input id={id} aria-describedby={hint ? `${id}-hint` : undefined} {...rest} className={cx(control, className)} /></Field>;
}
export function TextArea({ label, hint, className, ...rest }: FieldProps & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const id = useId();
  return <Field {...{ label, hint, id }}><textarea id={id} {...rest} className={cx(control, className)} /></Field>;
}
export function Select({ label, hint, className, children, ...rest }: FieldProps & SelectHTMLAttributes<HTMLSelectElement>) {
  const id = useId();
  return <Field {...{ label, hint, id }}><select id={id} {...rest} className={cx(control, className)}>{children}</select></Field>;
}
export function Check({ label, hint, ...rest }: FieldProps & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className="flex gap-2.5">
      <input id={id} type="checkbox" {...rest} className="mt-1 size-4 shrink-0 accent-(--post)" />
      <div><label htmlFor={id} className="font-medium">{label}</label>{hint && <p className="text-sm text-soft">{hint}</p>}</div>
    </div>
  );
}

export const Card = ({ children, className }: { children: ReactNode; className?: string }) =>
  <section className={cx('rounded-xl border border-line bg-card', className)}>{children}</section>;

const TONES = { neutral: 'bg-sunk text-soft', ok: 'bg-ok/12 text-ok', due: 'bg-due/12 text-due', warn: 'bg-warn/14 text-warn', post: 'bg-post/12 text-post' };
export type Tone = keyof typeof TONES;
export const Badge = ({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) =>
  <span className={cx('inline-block rounded-md px-2 py-0.5 text-xs font-semibold whitespace-nowrap', TONES[tone])}>{children}</span>;

export function Notice({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <div role={tone === 'due' ? 'alert' : 'status'} className={cx('rounded-lg px-4 py-3 text-sm', TONES[tone], tone === 'neutral' && 'text-ink')}>{children}</div>;
}
export const ErrorText = ({ error }: { error: Error | string | null | undefined }) =>
  error ? <Notice tone="due">{typeof error === 'string' ? error : error.message}</Notice> : null;
export const Loading = () => <p className="p-8 text-center text-soft" role="status">Loading…</p>;
export const Empty = ({ title, children }: { title: string; children?: ReactNode }) =>
  <div className="px-6 py-14 text-center"><p className="font-semibold">{title}</p>{children && <div className="mx-auto mt-1 max-w-prose text-soft">{children}</div>}</div>;
export const PageTitle = ({ children, actions, lead }: { children: ReactNode; actions?: ReactNode; lead?: ReactNode }) => (
  <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
    <div><h1 className="text-2xl font-bold tracking-tight">{children}</h1>{lead && <p className="mt-1 max-w-prose text-soft">{lead}</p>}</div>
    {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
  </header>
);

/** Wide tables scroll inside their own box; the page itself never does. */
export function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm [&_td]:px-4 [&_td]:py-3 [&_td]:align-top [&_tr]:border-t [&_tr]:border-line">
        <thead><tr className="border-none!">{head.map((h, i) => <th key={i} scope="col" className="px-4 py-2.5 font-semibold whitespace-nowrap text-soft">{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
export const Pager = ({ page, more, go }: { page: number; more: boolean; go: (p: number) => void }) =>
  page === 1 && !more ? null : (
    <nav className="flex items-center justify-between border-t border-line p-3" aria-label="Pages">
      <Button small disabled={page === 1} onClick={() => go(page - 1)}>Newer</Button>
      <span className="text-sm text-soft">Page {page}</span>
      <Button small disabled={!more} onClick={() => go(page + 1)}>Older</Button>
    </nav>
  );

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby={id} className="w-[min(34rem,calc(100vw-2rem))] rounded-xl border border-line bg-card p-0 text-ink shadow-2xl">
      <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <h2 id={id} className="text-lg font-bold">{title}</h2>
        <Button kind="quiet" small onClick={() => ref.current?.close()}>Close</Button>
      </div>
      <div className="max-h-[75dvh] overflow-y-auto p-5">{children}</div>
    </dialog>
  );
}

export function Copy({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return <Button small onClick={() => void navigator.clipboard.writeText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 1800); })}>{done ? 'Copied' : label}</Button>;
}

const ToastContext = createContext<(text: string, tone?: Tone) => void>(() => {});
export const useToast = () => useContext(ToastContext);
export function Toaster({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ text: string; tone: Tone; key: number } | null>(null);
  const show = useCallback((text: string, tone: Tone = 'ok') => setToast({ text, tone, key: Date.now() }), []);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 5000); return () => clearTimeout(t); }, [toast]);
  return (
    <ToastContext value={show}>
      {children}
      <div aria-live="polite" className="fixed inset-x-4 bottom-4 z-50 mx-auto w-fit max-w-md">
        {toast && <div key={toast.key} className="rounded-lg border border-line bg-card shadow-xl"><Notice tone={toast.tone}>{toast.text}</Notice></div>}
      </div>
    </ToastContext>
  );
}

/** Runs an action with a busy flag and shows its error as a toast. */
export function useAction(): [boolean, (job: () => Promise<unknown>, success?: string) => Promise<boolean>] {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const run = useCallback(async (job: () => Promise<unknown>, success?: string) => {
    setBusy(true);
    try { await job(); if (success) toast(success); return true; }
    catch (e) { toast((e as Error).message, 'due'); return false; }
    finally { setBusy(false); }
  }, [toast]);
  return [busy, run];
}
export { cx };
