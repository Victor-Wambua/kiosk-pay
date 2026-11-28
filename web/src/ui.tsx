import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { formatKes } from '../../shared/money';
import { nairobiTime } from '../../shared/time';
import { ApiError } from './api';
import { t } from './strings';

export const kes = formatKes;
export const timeOf = (iso: string) => nairobiTime(Date.parse(iso));

export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.code === 'offline' ? t.errors.offline : e.message;
  return t.errors.generic;
}

export function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return t.time.justNow;
  if (min < 60) return t.time.minAgo(min);
  return t.time.hoursAgo(Math.floor(min / 60));
}

export function useInterval(fn: () => void, ms: number | null): void {
  const saved = useRef(fn);
  saved.current = fn;
  useEffect(() => {
    if (ms === null) return;
    const id = setInterval(() => saved.current(), ms);
    return () => clearInterval(id);
  }, [ms]);
}

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useInterval(() => setNow(Date.now()), ms);
  return now;
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    addEventListener('online', on);
    addEventListener('offline', off);
    return () => {
      removeEventListener('online', on);
      removeEventListener('offline', off);
    };
  }, []);
  return online;
}

/** A large numeric keypad. Physical keyboards work too: digits, Backspace and Enter. */
export function Keypad(props: {
  onDigit: (d: string) => void;
  onBackspace: () => void;
  onEnter?: () => void;
  leftKey?: { label: string; aria: string; onPress: () => void } | null;
  disabled?: boolean;
  label: string;
}) {
  const { onDigit, onBackspace, onEnter, disabled } = props;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (disabled || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'))
        return;
      if (/^\d$/.test(e.key)) {
        onDigit(e.key);
        e.preventDefault();
      } else if (e.key === 'Backspace') {
        onBackspace();
        e.preventDefault();
      } else if (e.key === 'Enter' && onEnter && target?.tagName !== 'BUTTON') {
        onEnter();
        e.preventDefault();
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onDigit, onBackspace, onEnter, disabled]);
  const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  return (
    <div class="keypad" role="group" aria-label={props.label}>
      {digits.map((d) => (
        <button type="button" class="key" key={d} disabled={disabled} onClick={() => onDigit(d)}>
          {d}
        </button>
      ))}
      {props.leftKey ? (
        <button
          type="button"
          class="key key-soft"
          aria-label={props.leftKey.aria}
          disabled={disabled}
          onClick={props.leftKey.onPress}
        >
          {props.leftKey.label}
        </button>
      ) : (
        <span aria-hidden="true" />
      )}
      <button type="button" class="key" disabled={disabled} onClick={() => onDigit('0')}>
        0
      </button>
      <button
        type="button"
        class="key key-soft"
        aria-label={t.number.backspace}
        disabled={disabled}
        onClick={onBackspace}
      >
        <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false">
          <path
            d="M9 5h11v14H9l-6-7z M12 9l6 6 M18 9l-6 6"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </div>
  );
}

/** A modal confirm built on <dialog>, which traps focus and closes on Escape. */
export function Confirm(props: {
  open: boolean;
  title: string;
  children?: ComponentChildren;
  yes: string;
  no: string;
  danger?: boolean;
  onYes: () => void;
  onNo: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) d.showModal();
    if (!props.open && d.open) d.close();
  }, [props.open]);
  return (
    <dialog
      ref={ref}
      class="dialog"
      aria-labelledby="dialog-title"
      onCancel={(e) => (e.preventDefault(), props.onNo())}
    >
      <h2 id="dialog-title">{props.title}</h2>
      {props.children}
      <div class="row">
        <button type="button" class="btn btn-quiet" onClick={props.onNo}>
          {props.no}
        </button>
        <button type="button" class={props.danger ? 'btn btn-danger' : 'btn btn-primary'} onClick={props.onYes}>
          {props.yes}
        </button>
      </div>
    </dialog>
  );
}

export function ErrorNote(props: { error: string | null; id?: string }) {
  return (
    <p class="error" role="alert" id={props.id}>
      {props.error ?? ''}
    </p>
  );
}

export function Money(props: { value: number; size?: 'xl' | 'lg' | 'md' }) {
  return (
    <span class={`money money-${props.size ?? 'md'}`}>
      <span class="cur">KES</span> {kes(props.value)}
    </span>
  );
}
