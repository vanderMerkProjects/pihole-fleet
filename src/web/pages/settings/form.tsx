// Building blocks of the guided settings forms (DNS, DHCP, privacy). A form
// starts from one instance's values; only the settings the user changes are
// sent, through the same preview and apply as the generic setting writer.

import { createContext, Fragment, type ReactNode, useCallback, useContext, useId, useMemo, useState } from 'react';
import { parseUint } from '../../../shared/pihole-forms.js';
import { own } from '../../../shared/safe.js';
import type { ConfigRow, SettingsDiff } from '../../../shared/types.js';
import { InstancePicker, noneSelected, type Selection } from '../../components';

export interface Change {
  path: string;
  value?: unknown;
  fromInstance?: string;
}

export const show = (v: unknown) => (v === undefined ? '—' : typeof v === 'string' ? v || '""' : JSON.stringify(v));

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

interface FormState {
  diff: SettingsDiff;
  // Instances whose configuration could be read.
  readable: string[];
  // The instance the form shows where instances differ.
  base: string;
  row: (path: string) => ConfigRow | undefined;
  value: (path: string) => unknown;
  set: (path: string, value: unknown) => void;
  changed: (path: string) => boolean;
  // A field whose text can't be turned into a value reports it here.
  setInvalid: (path: string, problem: string | null) => void;
}

const FormContext = createContext<FormState | null>(null);

export function useForm(): FormState {
  const ctx = useContext(FormContext);
  if (!ctx) throw new Error('useForm outside a SettingsForm');
  return ctx;
}

export function SettingsForm({
  diff,
  paths,
  problems = () => [],
  onApply,
  children,
}: {
  diff: SettingsDiff;
  // Every setting the form shows.
  paths: string[];
  // Format checks on the values the form would apply (`changed` tells which
  // settings the user changed, so untouched values don't block a preview).
  problems?: (value: (path: string) => unknown, changed: (path: string) => boolean) => string[];
  onApply: (changes: Change[], targets: Selection) => void;
  children: ReactNode;
}) {
  const readable = useMemo(() => diff.instances.filter((i) => !Object.hasOwn(diff.errors, i)), [diff]);
  const rows = useMemo(() => new Map(diff.rows.map((r) => [r.path, r])), [diff]);
  const [base, setBase] = useState(readable.at(0) ?? '');
  const [draft, setDraft] = useState<Map<string, unknown>>(() => new Map());
  const [invalid, setInvalidMap] = useState<Map<string, string>>(() => new Map());
  const [epoch, setEpoch] = useState(0);
  const [targets, setTargets] = useState<Selection>(null);

  const row = useCallback((path: string) => rows.get(path), [rows]);
  const current = useCallback((path: string) => own(rows.get(path)?.values, base), [rows, base]);
  const value = useCallback((path: string) => (draft.has(path) ? draft.get(path) : current(path)), [draft, current]);
  // An edit put back to the base instance's value is dropped, so the form never
  // sends a field it shows as unchanged.
  const set = useCallback(
    (path: string, v: unknown) => {
      setDraft((d) => {
        const next = new Map(d);
        if (same(v, current(path))) next.delete(path);
        else next.set(path, v);
        return next;
      });
    },
    [current],
  );
  const changed = useCallback((path: string) => draft.has(path) && !same(draft.get(path), current(path)), [draft, current]);
  const setInvalid = useCallback((path: string, problem: string | null) => {
    setInvalidMap((m) => {
      if ((m.get(path) ?? null) === problem) return m;
      const next = new Map(m);
      if (problem) next.set(path, problem);
      else next.delete(path);
      return next;
    });
  }, []);

  const startOver = (nextBase: string) => {
    setBase(nextBase);
    setDraft(new Map());
    setInvalidMap(new Map());
    setEpoch((e) => e + 1);
  };

  const selected = targets ?? readable;
  // A change is sent when it changes something on a selected instance.
  const changes: Change[] = [...draft]
    .filter(([p, v]) => selected.some((i) => !same(own(rows.get(p)?.values, i), v)))
    .map(([path, v]) => ({ path, value: v }));
  const lockedConflicts = changes.flatMap((c) => {
    const r = rows.get(c.path);
    const locked = (r?.envLocked ?? []).filter((i) => selected.includes(i) && !same(own(r?.values, i), c.value));
    return locked.length
      ? [`${c.path} is set by an environment variable on ${locked.join(', ')}: leave it unchanged or apply to other instances.`]
      : [];
  });
  const formatProblems = problems(value, changed);
  const blockers = [...invalid.values(), ...formatProblems, ...lockedConflicts];
  const differing = paths.filter((p) => rows.get(p)?.differs);

  const state: FormState = { diff, readable, base, row, value, set, changed, setInvalid };
  return (
    <FormContext.Provider value={state}>
      <div className="settings-form">
        {differing.length > 0 && readable.length > 1 && (
          <div className="note row gap wrap">
            <span>
              The instances differ on {differing.length} of these settings. Where they differ, the form shows the values of
            </span>
            <select
              aria-label="Instance the form starts from"
              value={base}
              onChange={(e) => {
                startOver(e.target.value);
              }}
            >
              {readable.map((i) => (
                <option key={i} value={i}>
                  {i}
                </option>
              ))}
            </select>
            <span>Only the settings you change are applied.</span>
          </div>
        )}
        {/* Remounted when the form starts over, so editors holding their own text reload it. */}
        <Fragment key={epoch}>{children}</Fragment>
        <div className="card form-footer">
          {blockers.length > 0 && (
            <div className="error-box">
              {blockers.map((b) => (
                <div key={b}>{b}</div>
              ))}
            </div>
          )}
          <InstancePicker value={targets} onChange={setTargets} />
          <div className="row gap end">
            <span className="muted small">
              {changes.length === 0 ? 'No changes' : `${changes.length} setting(s) changed`}
            </span>
            <button
              type="button"
              disabled={draft.size === 0}
              onClick={() => {
                startOver(base);
              }}
            >
              Reset
            </button>
            <button
              type="button"
              className="primary"
              disabled={changes.length === 0 || blockers.length > 0 || noneSelected(targets)}
              onClick={() => {
                onApply(changes, targets);
              }}
            >
              Preview changes
            </button>
          </div>
        </div>
      </div>
    </FormContext.Provider>
  );
}

// What the instances hold for a setting, where they differ or where an
// environment variable sets it.
export function FieldMeta({ path }: { path: string }) {
  const { row, readable, changed } = useForm();
  const r = row(path);
  if (!r) return <span className="warn-text small">Not available on these Pi-hole versions.</span>;
  return (
    <>
      {changed(path) && <span className="tag changed">changed</span>}
      {r.envLocked.length > 0 && (
        <span className="tag" title="Set by an environment variable (FTLCONF_…); it can't be changed via the API">
          env: {r.envLocked.join(', ')}
        </span>
      )}
      {r.differs && (
        <span className="differs-values small">
          differs:{' '}
          {readable.map((i, n) => (
            <span key={i}>
              {n > 0 && ' · '}
              {i} <span className="mono">{show(own(r.values, i))}</span>
            </span>
          ))}
        </span>
      )}
    </>
  );
}

// Whether a field can be edited: not when the base instance doesn't have it
// (the form would start from nothing), or when an environment variable sets it
// on every instance.
export function useEditable(path: string): boolean {
  const { row, readable, base } = useForm();
  const r = row(path);
  if (!r || own(r.values, base) === undefined) return false;
  return !(readable.length > 0 && readable.every((i) => r.envLocked.includes(i)));
}

// A group of fields. For a section that edits one setting (a list), its
// markers go next to the title, so they don't push the rows down while typing.
export function Section({ title, path, children }: { title: string; path?: string; children: ReactNode }) {
  return (
    <section className="card form-section">
      <h2>
        {title}
        {path && (
          <span className="section-meta">
            <FieldMeta path={path} />
          </span>
        )}
      </h2>
      {children}
    </section>
  );
}

export function Help({ children }: { children: ReactNode }) {
  return <p className="muted small help">{children}</p>;
}

export function CheckField({ path, label, help }: { path: string; label: ReactNode; help?: ReactNode }) {
  const { value, set } = useForm();
  const editable = useEditable(path);
  const id = useId();
  return (
    <div className="field">
      <div className="check-row">
        <input
          id={id}
          type="checkbox"
          checked={value(path) === true}
          disabled={!editable}
          onChange={(e) => {
            set(path, e.target.checked);
          }}
        />
        <label htmlFor={id} className="inline">
          <strong>{label}</strong>
          <FieldMeta path={path} />
        </label>
      </div>
      {help && <Help>{help}</Help>}
    </div>
  );
}

export function TextField({
  path,
  label,
  help,
  placeholder,
}: {
  path: string;
  label: ReactNode;
  help?: ReactNode;
  placeholder?: string;
}) {
  const { value, set } = useForm();
  const editable = useEditable(path);
  const id = useId();
  const v = value(path);
  return (
    <div className="field">
      <div className="row gap wrap">
        <label htmlFor={id} className="inline">
          <strong>{label}</strong>
        </label>
        <FieldMeta path={path} />
      </div>
      <input
        id={id}
        className="mono"
        value={typeof v === 'string' ? v : ''}
        placeholder={placeholder}
        disabled={!editable}
        onChange={(e) => {
          set(path, e.target.value.trim());
        }}
      />
      {help && <Help>{help}</Help>}
    </div>
  );
}

// A whole number of at least 0. The text is kept while it isn't one yet.
export function NumberField({ path, label, help }: { path: string; label: ReactNode; help?: ReactNode }) {
  const { value, set, setInvalid } = useForm();
  const editable = useEditable(path);
  const id = useId();
  const v = value(path);
  const [text, setText] = useState(v === undefined ? '' : String(v));
  return (
    <div className="field">
      <div className="row gap wrap">
        <label htmlFor={id} className="inline">
          <strong>{label}</strong>
        </label>
        <input
          id={id}
          className="mono num-input"
          inputMode="numeric"
          value={text}
          disabled={!editable}
          onChange={(e) => {
            setText(e.target.value);
            const n = parseUint(e.target.value);
            setInvalid(path, n === null ? `${path} must be a whole number of at least 0.` : null);
            if (n !== null) set(path, n);
          }}
        />
        <FieldMeta path={path} />
      </div>
      {help && <Help>{help}</Help>}
    </div>
  );
}

export interface Choice {
  label: ReactNode;
  // Replaces Pi-hole's description of the value.
  help?: ReactNode;
}

// One of the values Pi-hole lists for an enum setting, with the form's label
// and help where it gives them, and Pi-hole's description otherwise.
export function RadioField({ path, choices = {} }: { path: string; choices?: Partial<Record<string, Choice>> }) {
  const { row, value, set } = useForm();
  const editable = useEditable(path);
  const name = useId();
  const r = row(path);
  return (
    <div className="field">
      <div className="row gap wrap">
        <FieldMeta path={path} />
      </div>
      {r?.options?.map((o) => {
        const id = `${name}-${String(o.value)}`;
        const choice = own(choices, String(o.value));
        const help = choice?.help ?? o.description;
        return (
          <div key={String(o.value)} className="radio-option">
            <input
              id={id}
              type="radio"
              name={name}
              checked={value(path) === o.value}
              disabled={!editable}
              onChange={() => {
                set(path, o.value);
              }}
            />
            <label htmlFor={id} className="inline">
              <strong>{choice?.label ?? String(o.value)}</strong>
              {help && <span className="muted small block-text">{help}</span>}
            </label>
          </div>
        );
      })}
    </div>
  );
}

// The string list of a setting as the form shows it.
export function useStringList(path: string): string[] {
  const { value } = useForm();
  const v = value(path);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
