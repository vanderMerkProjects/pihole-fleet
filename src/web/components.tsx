import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { InstanceResult, SyncSchedule } from '../shared/types.js';
import { ApiError } from './api';
import { Icon } from './icons';
import { useInstances } from './instances';
import { HostChecks } from './targets';

export function ResultsPanel({
  title,
  results,
  onRetryFailed,
  onClose,
}: {
  title: string;
  results: InstanceResult[];
  onRetryFailed?: (instances: string[]) => void;
  onClose: () => void;
}) {
  const failed = results.filter((r) => !r.ok && !r.skipped).map((r) => r.instance);
  const skipped = results.filter((r) => !r.ok && r.skipped).map((r) => r.instance);
  const allOk = results.every((r) => r.ok);
  return (
    <div className={`results ${allOk ? 'ok' : 'bad'}`} role="status">
      <div className="results-head">
        <strong>{title}</strong>
        <button type="button" className="link" onClick={onClose} aria-label="Dismiss">
          ✕
        </button>
      </div>
      <ul>
        {results.map((r) => (
          <li key={r.instance}>
            <span className={`dot ${r.ok ? 'ok' : r.skipped ? 'warn' : 'bad'}`} />
            <b>{r.instance}</b> {r.ok ? <span className="muted">{describe(r.data)}</span> : <span>{r.error}</span>}
            {!r.ok && r.hint && <div className="hint">{r.hint}</div>}
          </li>
        ))}
      </ul>
      {(failed.length > 0 || skipped.length > 0) && onRetryFailed && (
        <button type="button" onClick={() => { onRetryFailed([...failed, ...skipped]); }}>
          Retry on {[...failed, ...skipped].join(', ')}
        </button>
      )}
    </div>
  );
}

function describe(data: unknown): string {
  if (!data || typeof data !== 'object') return 'done';
  const parts = Object.entries(data as Record<string, unknown>)
    .filter(([, v]) => (typeof v === 'number' && v > 0) || (Array.isArray(v) && v.length > 0))
    .map(([k, v]) => (Array.isArray(v) ? `${k}: ${v.join(', ')}` : `${String(v)} ${k}`));
  return parts.length ? parts.join(' · ') : 'no changes needed';
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  const msg = error instanceof Error ? error.message : String(error);
  const details = error instanceof ApiError ? error.details : undefined;
  return (
    <div className="error-box">
      {msg}
      {details && (
        <ul>
          {details.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function InstanceErrors({ errors }: { errors: Record<string, string> }) {
  const entries = Object.entries(errors);
  if (!entries.length) return null;
  return (
    <div className="error-box">
      {entries.map(([i, e]) => (
        <div key={i}>
          <b>{i}</b> could not be read: {e}
        </div>
      ))}
    </div>
  );
}

// Instance selection in stored settings and jobs: null = every instance shown (the default), otherwise
// exactly the listed instances — an empty list means none, never "all".
export type Selection = string[] | null;

export const noneSelected = (sel: Selection): boolean => sel !== null && sel.length === 0;

export function InstancePicker({
  value,
  onChange,
  label = 'Apply to',
  exclude,
}: {
  value: Selection;
  onChange: (v: Selection) => void;
  label?: string;
  exclude?: string;
}) {
  const instances = useInstances().filter((i) => i.name !== exclude);
  const visible = instances.map((i) => i.name);
  // Only instances shown here count, so a hidden one can't sneak in.
  const selected = value === null ? visible : value.filter((n) => visible.includes(n));
  return (
    <HostChecks
      instances={instances}
      selected={selected}
      onChange={(next) => { onChange(next.length === visible.length ? null : next); }}
      label={label}
    />
  );
}

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  // Escape closes the dialog; focus moves into it on open and back on close.
  useEffect(() => {
    const opener = document.activeElement;
    dialog.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={dialog}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="link" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function useBusy() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(e);
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

// The Test button of a settings form. A result counts only for exactly the
// settings that were tested.
export function useTest<T>(run: ReturnType<typeof useBusy>['run'], input: () => T, send: (value: T) => Promise<unknown>) {
  const [testedFor, setTestedFor] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const test = async () => {
    const value = input();
    setTestedFor(null);
    setTesting(true);
    const ok = await run(() => send(value));
    setTesting(false);
    if (ok) setTestedFor(JSON.stringify(value));
  };
  const reset = () => { setTestedFor(null); };
  return { test, testing, tested: testedFor !== null && testedFor === JSON.stringify(input()), reset };
}

export function TestPassed({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="results ok test-passed" role="status">
      <Icon name="check" />
      <div>
        <strong>{title}</strong>
        {children && <div className="small">{children}</div>}
      </div>
    </div>
  );
}

export const fmt = new Intl.NumberFormat();

export function timeAgo(epochSeconds: number | null | undefined): string {
  if (!epochSeconds) return '—';
  const s = Math.max(0, Date.now() / 1000 - epochSeconds);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export function StatusBadge({ status }: { status: 'same' | 'missing' | 'differs' }) {
  const label = status === 'same' ? 'in sync' : status === 'missing' ? 'missing' : 'differs';
  return <span className={`badge ${status}`}>{label}</span>;
}

// Inline copy of favicon.svg (decorative).
export function Logo({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="7" fill="#1f6f5c" />
      <circle cx="11" cy="16" r="4" fill="#fff" />
      <circle cx="21" cy="11" r="3" fill="#bfe8dc" />
      <circle cx="21" cy="21" r="3" fill="#bfe8dc" />
    </svg>
  );
}

// Manual, every N minutes, or a cron expression with an optional time zone.
export function ScheduleEditor({
  value,
  onChange,
  minMinutes,
  defaultCron = '*/15 * * * *',
  disabled = false,
}: {
  value: SyncSchedule;
  onChange: (s: SyncSchedule) => void;
  minMinutes: number;
  defaultCron?: string;
  disabled?: boolean;
}) {
  return (
    <div className="row gap wrap">
      <select
        aria-label="Schedule type"
        value={value.type}
        disabled={disabled}
        onChange={(e) => {
          const t = e.target.value;
          onChange(
            t === 'interval'
              ? { type: 'interval', minutes: Math.max(15, minMinutes) }
              : t === 'cron'
                ? { type: 'cron', expression: defaultCron }
                : { type: 'manual' }
          );
        }}
      >
        <option value="manual">Manual only</option>
        <option value="interval">Every N minutes</option>
        <option value="cron">Cron expression</option>
      </select>
      {value.type === 'interval' && (
        <input
          aria-label="Minutes"
          type="number"
          min={minMinutes}
          value={value.minutes}
          disabled={disabled}
          onChange={(e) => {
            onChange({ type: 'interval', minutes: Number(e.target.value) || minMinutes });
          }}
        />
      )}
      {value.type === 'cron' && (
        <>
          <input
            aria-label="Cron expression"
            className="mono"
            value={value.expression}
            disabled={disabled}
            onChange={(e) => {
              onChange({ ...value, expression: e.target.value });
            }}
          />
          <input
            aria-label="Time zone"
            placeholder="Time zone (e.g. Europe/Amsterdam)"
            value={value.timezone ?? ''}
            disabled={disabled}
            onChange={(e) => {
              onChange({ ...value, timezone: e.target.value || undefined });
            }}
          />
        </>
      )}
    </div>
  );
}

export function scheduleText(s: SyncSchedule, manual = 'Manual only'): string {
  if (s.type === 'manual') return manual;
  if (s.type === 'interval') return `Every ${String(s.minutes)} min`;
  return `Cron ${s.expression}${s.timezone ? ` (${s.timezone})` : ''}`;
}
