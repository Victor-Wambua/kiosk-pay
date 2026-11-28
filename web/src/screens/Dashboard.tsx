import { useCallback, useEffect, useState } from 'preact/hooks';
import { addDays, nairobiDate } from '../../../shared/time';
import { api, type Compare, type Insights, type User, type Week } from '../api';
import { go } from '../router';
import { t } from '../strings';
import { Confirm, ErrorNote, Money, ago, errorText, kes, timeOf, useInterval, useNow } from '../ui';

const CACHE_KEY = 'kp_dash_cache';

interface Cached {
  userId: string;
  key: string;
  at: number;
  insights: Insights;
  week: Week | null;
}

function readCache(userId: string, key: string): Cached | null {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null') as Cached | null;
    return c && c.userId === userId && c.key === key ? c : null;
  } catch {
    return null;
  }
}

function writeCache(c: Cached): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(c));
  } catch {
    // storage full or blocked: the dashboard still works, just without an offline copy
  }
}

export function clearDashCache(): void {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    // ignore
  }
}

const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;

function CompareLine(props: { label: string; today: number; c: Compare }) {
  const diff = props.today - props.c.collected_kes;
  const word = diff > 0 ? t.dash.up(kes(diff)) : diff < 0 ? t.dash.down(kes(-diff)) : t.dash.same;
  const arrow = diff > 0 ? '▲' : diff < 0 ? '▼' : '=';
  return (
    <li>
      <span class="cmp-label">
        {props.label} {props.c.until ? t.dash.byTime(props.c.until) : `(${t.dash.wholeDay})`}
      </span>
      <span class="cmp-value">
        <Money value={props.c.collected_kes} /> · {props.c.paid_count} paid
      </span>
      <span class={`cmp-diff ${diff > 0 ? 'up' : diff < 0 ? 'down' : ''}`}>
        <span aria-hidden="true">{arrow} </span>
        {word}
      </span>
    </li>
  );
}

function HourChart(props: { data: Insights['by_hour'] }) {
  const max = Math.max(1, ...props.data.map((h) => h.paid_count));
  const first = props.data.findIndex((h) => h.paid_count > 0);
  const last = props.data.length - 1 - [...props.data].reverse().findIndex((h) => h.paid_count > 0);
  const from = first < 0 ? 7 : Math.min(first, 7);
  const to = first < 0 ? 21 : Math.max(last, 20);
  const hours = props.data.slice(from, to + 1);
  const w = 100 / hours.length;
  return (
    <figure class="chart">
      <svg viewBox="0 0 100 50" preserveAspectRatio="none" role="img" aria-label={t.dash.byHour} class="chart-svg">
        <title>{t.dash.byHour}</title>
        {hours.map((h, i) => {
          const height = (h.paid_count / max) * 44;
          return (
            <rect
              key={h.hour}
              x={i * w + w * 0.15}
              y={48 - height}
              width={w * 0.7}
              height={Math.max(height, h.paid_count ? 1 : 0)}
              class="bar"
            >
              <title>{t.dash.chartLabel(h.hour, h.paid_count, kes(h.collected_kes))}</title>
            </rect>
          );
        })}
        <line x1="0" y1="48" x2="100" y2="48" class="axis" />
      </svg>
      <div class="chart-labels" aria-hidden="true">
        <span>{hh(from)}</span>
        <span>{hh(Math.round((from + to) / 2))}</span>
        <span>{hh(to)}</span>
      </div>
    </figure>
  );
}

export function Dashboard(props: { user: User; online: boolean; day: string | null; scope: 'shop' | 'mine' }) {
  const today = nairobiDate(Date.now());
  const day = props.day ?? today;
  const isOwner = props.user.role === 'owner';
  const scopeQ = props.scope === 'mine' ? '&scope=mine' : '';
  const cacheKey = `${day}${scopeQ}`;
  const cached = readCache(props.user.id, cacheKey);
  const [data, setData] = useState<Insights | null>(cached?.insights ?? null);
  const [week, setWeek] = useState<Week | null>(cached?.week ?? null);
  const [at, setAt] = useState<number | null>(cached?.at ?? null);
  const [error, setError] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reason, setReason] = useState('');
  const now = useNow(30_000);

  const load = useCallback(async () => {
    try {
      const [ins, wk] = await Promise.all([
        api<Insights>('GET', `/api/insights?day=${day}${scopeQ}`, undefined, { background: true }),
        api<Week>('GET', `/api/insights/week?end=${day}${scopeQ}`, undefined, { background: true }),
      ]);
      setData(ins);
      setWeek(wk);
      const stamp = Date.now();
      setAt(stamp);
      setError(null);
      writeCache({ userId: props.user.id, key: cacheKey, at: stamp, insights: ins, week: wk });
    } catch (e) {
      setError(errorText(e));
    }
  }, [day, scopeQ, cacheKey, props.user.id]);

  useEffect(() => {
    const c = readCache(props.user.id, cacheKey);
    setData(c?.insights ?? null);
    setWeek(c?.week ?? null);
    setAt(c?.at ?? null);
    load();
  }, [load]);
  useInterval(load, props.online && day === today ? 30_000 : null);

  const setDay = (d: string) => go(`/dashboard?day=${d}${props.scope === 'mine' ? '&scope=mine' : ''}`, true);

  const closeDay = async () => {
    setConfirmClose(false);
    try {
      await api('POST', `/api/days/${day}/close`, {});
      await load();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const reopen = async () => {
    try {
      await api('POST', `/api/days/${day}/reopen`, { reason });
      setReopenOpen(false);
      setReason('');
      await load();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const v = data?.verified;
  return (
    <main id="main" class="screen dash">
      <h1 class="screen-title">{t.dash.title}</h1>
      <div class="day-picker">
        <button
          type="button"
          class="btn btn-quiet btn-small"
          aria-label={t.dash.prevDay}
          onClick={() => setDay(addDays(day, -1))}
        >
          ‹
        </button>
        <label class="sr-only" for="day-input">
          {t.dash.day}
        </label>
        <input
          id="day-input"
          type="date"
          value={day}
          max={today}
          onChange={(e) => (e.target as HTMLInputElement).value && setDay((e.target as HTMLInputElement).value)}
        />
        <button
          type="button"
          class="btn btn-quiet btn-small"
          aria-label={t.dash.nextDay}
          disabled={day >= today}
          onClick={() => setDay(addDays(day, 1))}
        >
          ›
        </button>
        {day !== today && (
          <button type="button" class="btn btn-quiet btn-small" onClick={() => setDay(today)}>
            {t.dash.today}
          </button>
        )}
      </div>
      <div class="scope" role="group" aria-label="Scope">
        <button type="button" aria-pressed={props.scope === 'shop'} onClick={() => go(`/dashboard?day=${day}`, true)}>
          {t.dash.scopeShop}
        </button>
        <button
          type="button"
          aria-pressed={props.scope === 'mine'}
          onClick={() => go(`/dashboard?day=${day}&scope=mine`, true)}
        >
          {t.dash.scopeMine}
        </button>
      </div>
      <p class="fresh small" role="status">
        {!props.online && data ? `${t.dash.stale} ` : ''}
        {at ? t.dash.freshness(timeOf(new Date(at).toISOString()), ago(now - at)) : ''}{' '}
        <button type="button" class="link" onClick={load} disabled={!props.online}>
          {t.dash.refresh}
        </button>
      </p>
      <ErrorNote error={props.online ? error : null} />
      {!data || !v ? (
        <p class="muted">…</p>
      ) : (
        <>
          <section class="ledger" aria-labelledby="collected-title">
            <h2 id="collected-title" class="ledger-label">
              {t.dash.collected}
            </h2>
            <p class="ledger-total">
              <Money value={v.collected_kes} size="xl" />
            </p>
            <dl class="stats">
              <div>
                <dt>{t.dash.paidSales}</dt>
                <dd>{v.paid_count}</dd>
              </div>
              <div>
                <dt>{t.dash.average}</dt>
                <dd>{v.average_kes === null ? '–' : kes(v.average_kes)}</dd>
              </div>
              <div>
                <dt>{t.dash.successRate}</dt>
                <dd>
                  {v.success_rate.percent === null ? '–' : `${v.success_rate.percent}%`}
                  <span class="small muted block">
                    {t.dash.successDetail(v.success_rate.paid, v.success_rate.requested)}
                  </span>
                </dd>
              </div>
            </dl>
            <ul class="compare">
              <CompareLine label={t.dash.vsYesterday} today={v.collected_kes} c={data.compare.yesterday} />
              <CompareLine label={t.dash.vsLastWeek} today={v.collected_kes} c={data.compare.last_week} />
            </ul>
            <p class="manual-line">
              <span>{t.dash.manual}</span>
              <span>
                <Money value={data.manual.amount_kes} />{' '}
                <span class="small muted">{t.dash.manualDetail(data.manual.count)}</span>
              </span>
            </p>
          </section>

          <section aria-labelledby="attention-title" class="card">
            <h2 id="attention-title">{t.dash.attention}</h2>
            {data.attention.length === 0 ? (
              <p class="muted">{t.dash.attentionNone}</p>
            ) : (
              <ul class="list">
                {data.attention.map((a) => (
                  <li key={a.id}>
                    <a href={`#/sale/${a.id}`} class="list-row">
                      <span class="mono">{a.ref}</span>
                      <span>{a.reasons.map((r) => t.attention[r] ?? r).join('; ')}</span>
                      <span class="num">{kes(a.amount)}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="hour-title" class="card">
            <h2 id="hour-title">{t.dash.byHour}</h2>
            <HourChart data={data.by_hour} />
            <p class="small">
              {t.dash.busiest}: <strong>{data.busiest_hour === null ? '–' : hh(data.busiest_hour)}</strong> ·{' '}
              {t.dash.slowest}: <strong>{data.slowest_hour === null ? '–' : hh(data.slowest_hour)}</strong>
            </p>
            <details>
              <summary>{t.dash.showTable}</summary>
              <table class="table">
                <caption class="sr-only">{t.dash.byHour}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t.dash.hour}</th>
                    <th scope="col" class="num">
                      {t.dash.sales}
                    </th>
                    <th scope="col" class="num">
                      {t.dash.amount}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.by_hour
                    .filter((h) => h.paid_count > 0)
                    .map((h) => (
                      <tr key={h.hour}>
                        <th scope="row">{hh(h.hour)}</th>
                        <td class="num">{h.paid_count}</td>
                        <td class="num">{kes(h.collected_kes)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </details>
          </section>

          <section aria-labelledby="outcomes-title" class="card">
            <h2 id="outcomes-title">{t.dash.outcomes}</h2>
            <ul class="list">
              {Object.entries(data.outcomes).map(([k, n]) => (
                <li key={k}>
                  <a class="list-row" href={`#/sales?day=${day}&status=${k === 'waiting' ? 'requesting,pending' : k}`}>
                    <span>{t.dash.outcomeNames[k] ?? k}</span>
                    <span class="num">{n}</span>
                  </a>
                </li>
              ))}
            </ul>
          </section>

          {isOwner && data.per_attendant && (
            <section aria-labelledby="per-title" class="card">
              <h2 id="per-title">{t.dash.perAttendant}</h2>
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">{t.dash.attendant}</th>
                    <th scope="col" class="num">
                      KES
                    </th>
                    <th scope="col" class="num">
                      {t.dash.paidSales}
                    </th>
                    <th scope="col" class="num">
                      {t.dash.successRate}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.per_attendant.map((a) => (
                    <tr key={a.id}>
                      <th scope="row">{a.name}</th>
                      <td class="num">{kes(a.collected_kes)}</td>
                      <td class="num">{a.paid_count}</td>
                      <td class="num">{a.success_percent === null ? '–' : `${a.success_percent}%`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {week && (
            <section aria-labelledby="week-title" class="card">
              <h2 id="week-title">{t.dash.week}</h2>
              <table class="table week">
                <thead>
                  <tr>
                    <th scope="col">{t.dash.day}</th>
                    <th scope="col" class="num">
                      KES
                    </th>
                    <th scope="col" class="num">
                      {t.dash.paidSales}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {week.days.map((d) => (
                    <tr key={d.day} class={d.day === day ? 'current' : ''}>
                      <th scope="row">
                        <a href={`#/dashboard?day=${d.day}`}>
                          {new Date(`${d.day}T12:00:00Z`).toLocaleDateString('en-GB', {
                            weekday: 'short',
                            day: 'numeric',
                            month: 'short',
                            timeZone: 'UTC',
                          })}
                        </a>
                      </th>
                      <td class="num">
                        <span
                          class="weekbar"
                          style={{
                            '--w': `${(d.collected_kes / Math.max(1, ...week.days.map((x) => x.collected_kes))) * 100}%`,
                          }}
                          aria-hidden="true"
                        />
                        <span>{kes(d.collected_kes)}</span>
                      </td>
                      <td class="num">{d.paid_count}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">Total</th>
                    <td class="num">{kes(week.collected_kes)}</td>
                    <td class="num">{week.paid_count}</td>
                  </tr>
                </tfoot>
              </table>
            </section>
          )}

          <section aria-labelledby="close-title" class="card close">
            <h2 id="close-title">{t.dash.close}</h2>
            {data.close.closed && data.close.summary ? (
              <>
                <p>{t.dash.closedBy(data.close.closed_by_name ?? '', timeOf(data.close.closed_at!))}</p>
                <dl class="receipt frozen" aria-label={t.dash.frozen}>
                  <div>
                    <dt>{t.dash.collected}</dt>
                    <dd>
                      <Money value={data.close.summary.verified.collected_kes} />
                    </dd>
                  </div>
                  <div>
                    <dt>{t.dash.paidSales}</dt>
                    <dd>{data.close.summary.verified.paid_count}</dd>
                  </div>
                  <div>
                    <dt>{t.dash.manual}</dt>
                    <dd>
                      <Money value={data.close.summary.manual.amount_kes} />
                    </dd>
                  </div>
                  {Object.entries(data.close.summary.outcomes)
                    .filter(([, n]) => n > 0)
                    .map(([k, n]) => (
                      <div key={k}>
                        <dt>{t.dash.outcomeNames[k] ?? k}</dt>
                        <dd>{n}</dd>
                      </div>
                    ))}
                </dl>
                {data.close.changed_since_close && (
                  <p class="warn-box">
                    {t.dash.changedSince} KES {kes(data.close.changed_since_close.collected_kes)} ·{' '}
                    {data.close.changed_since_close.paid_count} paid
                  </p>
                )}
                {isOwner && (
                  <button type="button" class="btn btn-quiet" onClick={() => setReopenOpen(true)}>
                    {t.dash.reopen}
                  </button>
                )}
              </>
            ) : (
              <>
                <p class="muted">{t.dash.notClosed}</p>
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={!props.online}
                  onClick={() => setConfirmClose(true)}
                >
                  {t.dash.closeButton}
                </button>
              </>
            )}
          </section>
        </>
      )}
      <Confirm
        open={confirmClose}
        title={t.dash.closeButton}
        yes={t.dash.closeYes}
        no={t.status.keep}
        onYes={closeDay}
        onNo={() => setConfirmClose(false)}
      >
        <p>{t.dash.closeConfirm}</p>
      </Confirm>
      <Confirm
        open={reopenOpen}
        title={t.dash.reopen}
        yes={t.dash.reopenYes}
        no={t.status.keep}
        onYes={reopen}
        onNo={() => setReopenOpen(false)}
      >
        <label class="field">
          {t.dash.reopenReason}
          <input value={reason} maxLength={120} onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
        </label>
      </Confirm>
    </main>
  );
}
