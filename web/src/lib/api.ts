// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useCallback, useEffect, useState } from 'react';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function api<T = any>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method, credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? null : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'No connection to the server. Check your network and try again.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, res.status === 429 && !data?.message ? 'Too many requests. Wait a minute and try again.' : data?.message ?? `The server answered with an error (${res.status}).`);
  }
  return data as T;
}

/** Loads a path, keeps the old data while reloading, and can poll. */
export function useLoad<T = any>(path: string | null, pollMs?: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>(path).then((d) => { if (live) { setData(d); setError(null); } }, (e) => { if (live) setError(e); });
    return () => { live = false; };
  }, [path, tick]);
  useEffect(() => {
    if (!pollMs) return;
    const timer = setInterval(() => { if (!document.hidden) setTick((t) => t + 1); }, pollMs);
    return () => clearInterval(timer);
  }, [pollMs]);
  return { data, error, reload: useCallback(() => setTick((t) => t + 1), []) };
}

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const when = (v: string | null | undefined): string => (v ? DATE.format(new Date(v)) : '');
export function ago(v: string): string {
  const s = (Date.now() - new Date(v).getTime()) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(new Date(v));
}
export const bytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
export const usd = (n: number | string | null | undefined): string =>
  n === null || n === undefined ? '' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(Number(n));
export const short = (s: string | null | undefined, n = 6): string => (!s ? '' : s.length <= n * 2 + 1 ? s : `${s.slice(0, n)}…${s.slice(-n)}`);
