import { useEffect, useState } from 'preact/hooks';
import { addDays, nairobiDate } from '../../../shared/time';
import { api, type SaleListItem, type Shop } from '../api';
import { t } from '../strings';
import { ErrorNote, errorText, kes, timeOf } from '../ui';

interface Person {
  id: string;
  name: string;
  role: 'owner' | 'attendant';
  active: boolean;
  locked: boolean;
}

function People() {
  const [people, setPeople] = useState<Person[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const load = () => api<Person[]>('GET', '/api/users').then(setPeople, (e) => setError(errorText(e)));
  useEffect(() => {
    load();
  }, []);
  const change = async (p: Person, body: Record<string, unknown>) => {
    setError(null);
    try {
      await api('PATCH', `/api/users/${p.id}`, body);
      setStatus(t.owner.saved);
      load();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const add = async (e: Event) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const f = new FormData(form);
    setError(null);
    try {
      await api('POST', '/api/users', { name: f.get('name'), pin: f.get('pin'), role: f.get('role') });
      form.reset();
      setStatus(t.owner.saved);
      load();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <section class="card" aria-labelledby="people-title">
      <h2 id="people-title">{t.owner.people}</h2>
      <ul class="list">
        {people.map((p) => (
          <li key={p.id} class="person-row">
            <div>
              <strong>{p.name}</strong>{' '}
              <span class="muted small">{p.role === 'owner' ? t.owner.owner : t.owner.attendant}</span>
              {!p.active && <span class="tag">{t.owner.inactive}</span>}
              {p.locked && <span class="tag">{t.owner.locked}</span>}
            </div>
            <div class="row-actions">
              <button
                type="button"
                class="btn btn-quiet btn-small"
                onClick={() => {
                  const pin = prompt(`${t.owner.newPin}: ${p.name}`);
                  if (pin) change(p, { pin });
                }}
              >
                {t.owner.resetPin}
              </button>
              <button
                type="button"
                class="btn btn-quiet btn-small"
                onClick={() => change(p, { role: p.role === 'owner' ? 'attendant' : 'owner' })}
              >
                {p.role === 'owner' ? t.owner.makeAttendant : t.owner.makeOwner}
              </button>
              <button type="button" class="btn btn-quiet btn-small" onClick={() => change(p, { active: !p.active })}>
                {p.active ? t.owner.deactivate : t.owner.reactivate}
              </button>
              {p.locked && (
                <button type="button" class="btn btn-quiet btn-small" onClick={() => change(p, { unlock: true })}>
                  {t.owner.unlock}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <form class="form" onSubmit={add}>
        <h3>{t.owner.addPerson}</h3>
        <label>
          {t.owner.name}
          <input name="name" required maxLength={40} autocomplete="off" />
        </label>
        <label>
          {t.owner.pin}
          <input name="pin" required inputMode="numeric" pattern="\d{6}" maxLength={6} autocomplete="new-password" />
        </label>
        <label>
          {t.owner.role}
          <select name="role">
            <option value="attendant">{t.owner.attendant}</option>
            <option value="owner">{t.owner.owner}</option>
          </select>
        </label>
        <button class="btn btn-primary">{t.owner.add}</button>
      </form>
      <ErrorNote error={error} />
      <p role="status" class="small">
        {status}
      </p>
    </section>
  );
}

function Settings(props: { shop: Shop; onSaved: (s: Shop) => void }) {
  const [kind, setKind] = useState<string>(props.shop.fallback?.kind ?? '');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const save = async (e: Event) => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    setError(null);
    try {
      const s = await api<Shop>('PATCH', '/api/shop', {
        name: f.get('name'),
        max_sale_kes: Number(f.get('max')),
        confirm_above_kes: Number(f.get('confirm')),
        fallback: kind
          ? { kind, number: String(f.get('number') ?? ''), account: String(f.get('account') ?? '') }
          : null,
      });
      props.onSaved(s);
      setStatus(t.owner.saved);
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <section class="card" aria-labelledby="settings-title">
      <h2 id="settings-title">{t.owner.settings}</h2>
      <form class="form" onSubmit={save}>
        <label>
          {t.owner.shopName}
          <input name="name" defaultValue={props.shop.name} required maxLength={60} />
        </label>
        <label>
          {t.owner.fallbackKind}
          <select value={kind} onChange={(e) => setKind((e.target as HTMLSelectElement).value)}>
            <option value="">{t.owner.none}</option>
            <option value="till">{t.owner.till}</option>
            <option value="paybill">{t.owner.paybill}</option>
          </select>
        </label>
        {kind && (
          <label>
            {t.owner.fallbackNumber}
            <input
              name="number"
              defaultValue={props.shop.fallback?.number ?? ''}
              inputMode="numeric"
              pattern="\d{5,7}"
              required
            />
          </label>
        )}
        {kind === 'paybill' && (
          <label>
            {t.owner.fallbackAccount}
            <input name="account" defaultValue={props.shop.fallback?.account ?? ''} maxLength={20} />
          </label>
        )}
        <label>
          {t.owner.maxSale}
          <input
            name="max"
            type="number"
            min={1}
            max={150000}
            step={1}
            defaultValue={String(props.shop.max_sale_kes)}
            required
          />
        </label>
        <label>
          {t.owner.confirmAbove}
          <input
            name="confirm"
            type="number"
            min={1}
            max={150000}
            step={1}
            defaultValue={String(props.shop.confirm_above_kes)}
            required
          />
        </label>
        <button class="btn btn-primary">{t.owner.save}</button>
      </form>
      <ErrorNote error={error} />
      <p role="status" class="small">
        {status}
      </p>
    </section>
  );
}

function Export() {
  const today = nairobiDate(Date.now());
  const [from, setFrom] = useState(addDays(today, -6));
  const [to, setTo] = useState(today);
  return (
    <section class="card" aria-labelledby="export-title">
      <h2 id="export-title">{t.owner.export}</h2>
      <p class="small muted">{t.owner.exportNote}</p>
      <div class="form form-inline">
        <label>
          {t.owner.from}
          <input type="date" value={from} max={to} onChange={(e) => setFrom((e.target as HTMLInputElement).value)} />
        </label>
        <label>
          {t.owner.to}
          <input type="date" value={to} max={today} onChange={(e) => setTo((e.target as HTMLInputElement).value)} />
        </label>
      </div>
      <a class="btn btn-primary" href={`/api/export.csv?from=${from}&to=${to}`} download>
        {t.owner.download}
      </a>
    </section>
  );
}

function Customers() {
  const [list, setList] = useState<{ id: string; phone_masked: string; last_used_at: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<typeof list>('GET', '/api/customers').then(setList, (e) => setError(errorText(e)));
  }, []);
  const del = async (id: string) => {
    try {
      await api('DELETE', `/api/customers/${id}`);
      setList((l) => l.filter((c) => c.id !== id));
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <section class="card" aria-labelledby="customers-title">
      <h2 id="customers-title">{t.owner.customers}</h2>
      <p class="small muted">{t.owner.customersNote}</p>
      <ul class="list">
        {list.map((c) => (
          <li key={c.id} class="list-row">
            <span class="mono">{c.phone_masked}</span>
            <button
              type="button"
              class="btn btn-quiet btn-small"
              aria-label={t.number.deleteSaved(c.phone_masked)}
              onClick={() => del(c.id)}
            >
              {t.owner.delete}
            </button>
          </li>
        ))}
      </ul>
      <ErrorNote error={error} />
    </section>
  );
}

function Audit() {
  const [rows, setRows] = useState<{ id: number; at: string; action: string; actor_name: string | null }[]>([]);
  useEffect(() => {
    api<typeof rows>('GET', '/api/audit').then(setRows, () => setRows([]));
  }, []);
  return (
    <section class="card" aria-labelledby="audit-title">
      <h2 id="audit-title">{t.owner.audit}</h2>
      <p class="small muted">{t.owner.auditNote}</p>
      <details>
        <summary>{rows.length} entries</summary>
        <ul class="list small">
          {rows.map((r) => (
            <li key={r.id} class="list-row">
              <span class="mono">{timeOf(r.at)}</span>
              <span>{r.action.replace(/_/g, ' ')}</span>
              <span class="muted">{r.actor_name ?? 'system'}</span>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

export function OwnerScreen(props: { shop: Shop; onShop: (s: Shop) => void }) {
  return (
    <main id="main" class="screen">
      <h1 class="screen-title">{t.owner.title}</h1>
      <People />
      <Settings shop={props.shop} onSaved={props.onShop} />
      <Export />
      <Customers />
      <Audit />
    </main>
  );
}

export function SalesList(props: { day: string | null; status: string | null }) {
  const day = props.day ?? nairobiDate(Date.now());
  const [rows, setRows] = useState<SaleListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setRows(null);
    api<SaleListItem[]>('GET', `/api/sales?day=${day}${props.status ? `&status=${props.status}` : ''}`).then(
      setRows,
      (e) => setError(errorText(e)),
    );
  }, [day, props.status]);
  return (
    <main id="main" class="screen">
      <h1 class="screen-title">{t.salesList.title}</h1>
      <p class="muted">
        {day}
        {props.status
          ? ` · ${props.status
              .split(',')
              .map((s) => t.statusWord[s] ?? s)
              .join(', ')}`
          : ''}
        {props.status && (
          <>
            {' '}
            <a href={`#/sales?day=${day}`}>{t.salesList.all}</a>
          </>
        )}
      </p>
      <ErrorNote error={error} />
      {rows && rows.length === 0 && <p class="muted">{t.salesList.none}</p>}
      <ul class="list">
        {rows?.map((s) => (
          <li key={s.id}>
            <a
              class="list-row sale-row"
              href={`#/sale/${s.id}`}
              aria-label={`${t.salesList.open(s.ref)}: ${t.statusWord[s.confirming ? 'confirming' : s.status]}, KES ${kes(s.amount)}`}
            >
              <span class="mono">{timeOf(s.created_at)}</span>
              <span class="mono">{s.ref}</span>
              <span class={`word word-${s.status}`}>{t.statusWord[s.confirming ? 'confirming' : s.status]}</span>
              <span class="num">{kes(s.amount)}</span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}
