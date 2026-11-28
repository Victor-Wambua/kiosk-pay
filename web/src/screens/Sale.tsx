import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { checkAmount, pressAmountDigit } from '../../../shared/money';
import { checkPhoneInput, groupPartial, groupPhone } from '../../../shared/phone';
import { api, ApiError, newKey, type AppInfo, type Sale, type Shop } from '../api';
import { cueEnabled, playPaidCue } from '../cue';
import { go } from '../router';
import { t } from '../strings';
import { Confirm, ErrorNote, Keypad, Money, errorText, kes, timeOf, useInterval, useNow } from '../ui';

interface SavedCustomer {
  id: string;
  phone_masked: string;
}

type Who = { kind: 'typed'; digits: string; normalised: string } | { kind: 'saved'; id: string; masked: string };

export function NewSale(props: { shop: Shop; app: AppInfo; online: boolean }) {
  const [step, setStep] = useState<'number' | 'amount'>('number');
  const [digits, setDigits] = useState('');
  const [who, setWho] = useState<Who | null>(null);
  const [save, setSave] = useState(false);
  const [consent, setConsent] = useState(false);
  const [saved, setSaved] = useState<SavedCustomer[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [scenario, setScenario] = useState('success');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmLarge, setConfirmLarge] = useState(false);
  // One idempotency key per draft: a double tap or a retried request finds the same sale.
  const clientKey = useRef(newKey());
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    api<SavedCustomer[]>('GET', '/api/customers')
      .then(setSaved)
      .catch(() => setSaved([]));
  }, []);
  useEffect(() => headingRef.current?.focus(), [step]);

  const check = checkPhoneInput(digits);
  const addDigit = useCallback((d: string) => (setNote(null), setDigits((x) => (x.length >= 12 ? x : x + d))), []);
  const back = useCallback(() => setDigits((x) => x.slice(0, -1)), []);
  const toAmount = useCallback(() => {
    if (check.state !== 'valid') return;
    setWho({ kind: 'typed', digits, normalised: check.normalised });
    clientKey.current = newKey();
    setStep('amount');
  }, [check, digits]);

  const amountCheck = checkAmount(amount, props.shop.max_sale_kes, props.shop.confirm_above_kes);
  const addAmount = useCallback(
    (d: string) => setAmount((a) => pressAmountDigit(a, d, props.shop.max_sale_kes)),
    [props.shop.max_sale_kes],
  );
  const backAmount = useCallback(() => setAmount((a) => a.slice(0, -1)), []);

  const request = useCallback(
    async (confirmed: boolean) => {
      if (!who || !amountCheck.ok || busy || !props.online) return;
      if (amountCheck.needsConfirm && !confirmed) {
        setConfirmLarge(true);
        return;
      }
      setConfirmLarge(false);
      setBusy(true);
      setError(null);
      try {
        const sale = await api<Sale>('POST', '/api/sales', {
          client_key: clientKey.current,
          amount: amountCheck.amount,
          ...(who.kind === 'typed'
            ? { phone: who.digits, save_customer: save, customer_consent: save && consent }
            : { customer_id: who.id }),
          ...(props.app.scenarios.length ? { scenario } : {}),
          confirmed_large: amountCheck.needsConfirm,
        });
        go(`/sale/${sale.id}`);
      } catch (e) {
        setError(errorText(e));
        // A refused request created nothing; a new key lets the attendant try again after fixing it.
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.code !== 'rate_limited')
          clientKey.current = newKey();
        setBusy(false);
      }
    },
    [who, amountCheck, busy, props.online, save, consent, scenario, props.app.scenarios.length],
  );

  const forget = async () => {
    try {
      const r = await api<{ deleted: boolean }>('POST', '/api/customers/forget', { phone: digits });
      setNote(r.deleted ? t.number.forgotten : t.number.nothingToForget);
      api<SavedCustomer[]>('GET', '/api/customers').then(setSaved, () => undefined);
    } catch (e) {
      setNote(errorText(e));
    }
  };

  const deleteSaved = async (c: SavedCustomer) => {
    try {
      await api('DELETE', `/api/customers/${c.id}`);
      setSaved((s) => s.filter((x) => x.id !== c.id));
    } catch (e) {
      setNote(errorText(e));
    }
  };

  if (step === 'number') {
    const hint =
      check.state === 'valid'
        ? t.number.valid
        : check.state === 'invalid'
          ? check.hint === 'start'
            ? t.number.hintBadStart
            : t.number.hintLength
          : check.state === 'partial' && check.hint === 'more'
            ? t.number.hintMore
            : t.number.hintStart;
    return (
      <main id="main" class="screen screen-sale">
        <p class="step">{t.number.step}</p>
        <h1 class="screen-title" tabIndex={-1} ref={headingRef}>
          {t.number.title}
        </h1>
        <output
          class={`readout ${check.state === 'invalid' ? 'readout-bad' : ''}`}
          aria-live="polite"
          aria-describedby="phone-hint"
        >
          {digits ? (
            check.state === 'valid' ? (
              groupPhone(check.normalised)
            ) : (
              groupPartial(digits)
            )
          ) : (
            <span class="placeholder">{t.number.placeholder}</span>
          )}
        </output>
        <p
          id="phone-hint"
          class={`hint ${check.state === 'invalid' ? 'hint-bad' : check.state === 'valid' ? 'hint-ok' : ''}`}
        >
          {hint}
          {check.state === 'valid' && <span> {t.number.checkWithCustomer}</span>}
        </p>
        <Keypad
          label={t.number.title}
          onDigit={addDigit}
          onBackspace={back}
          onEnter={toAmount}
          leftKey={digits ? { label: t.number.clear, aria: t.number.clear, onPress: () => setDigits('') } : null}
        />
        {check.state === 'valid' && (
          <fieldset class="consent">
            <label class="check">
              <input type="checkbox" checked={save} onChange={(e) => setSave((e.target as HTMLInputElement).checked)} />
              <span>{t.number.save}</span>
            </label>
            {save && (
              <label class="check">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => setConsent((e.target as HTMLInputElement).checked)}
                />
                <span>{t.number.consent}</span>
              </label>
            )}
            <button type="button" class="btn btn-quiet btn-small" onClick={forget}>
              {t.number.forget}
            </button>
          </fieldset>
        )}
        <p role="status" class="note">
          {note ?? ''}
        </p>
        <div class="actions">
          <button type="button" class="btn btn-quiet" onClick={() => go('/')}>
            {t.number.cancel}
          </button>
          <button
            type="button"
            class="btn btn-primary"
            disabled={check.state !== 'valid' || (save && !consent)}
            onClick={toAmount}
          >
            {t.number.next}
          </button>
        </div>
        <section aria-labelledby="saved-title" class="saved">
          <h2 id="saved-title">{t.number.recent}</h2>
          {saved.length === 0 ? (
            <p class="muted small">{t.number.recentNone}</p>
          ) : (
            <ul>
              {saved.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    class="saved-use mono"
                    aria-label={t.number.useSaved(c.phone_masked)}
                    onClick={() => {
                      setWho({ kind: 'saved', id: c.id, masked: c.phone_masked });
                      clientKey.current = newKey();
                      setStep('amount');
                    }}
                  >
                    {c.phone_masked}
                  </button>
                  <button
                    type="button"
                    class="saved-delete"
                    aria-label={t.number.deleteSaved(c.phone_masked)}
                    onClick={() => deleteSaved(c)}
                  >
                    {t.owner.delete}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    );
  }

  const whoLabel = who?.kind === 'typed' ? groupPhone(who.normalised) : (who?.masked ?? '');
  const canRequest = amountCheck.ok && props.online && !busy;
  return (
    <main id="main" class="screen screen-sale">
      <p class="step">{t.amount.step}</p>
      <h1 class="screen-title" tabIndex={-1} ref={headingRef}>
        {t.amount.title}
      </h1>
      <p class="to mono">{t.amount.to(whoLabel)}</p>
      <output class="readout readout-amount" aria-live="polite">
        <span class="cur">{t.amount.kes}</span> {amount ? kes(Number(amount)) : '0'}
      </output>
      <p class="hint">{t.amount.max(kes(props.shop.max_sale_kes))}</p>
      <Keypad
        label={t.amount.title}
        onDigit={addAmount}
        onBackspace={backAmount}
        onEnter={() => request(false)}
        disabled={busy}
      />
      {props.app.scenarios.length > 0 && (
        <label class="scenario">
          {t.amount.scenario}
          <select value={scenario} onChange={(e) => setScenario((e.target as HTMLSelectElement).value)}>
            {props.app.scenarios.map((s) => (
              <option key={s} value={s}>
                {s.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </label>
      )}
      <ErrorNote error={error ?? (!props.online ? t.amount.offlineOff : null)} />
      <div class="actions">
        <button type="button" class="btn btn-quiet" disabled={busy} onClick={() => (setStep('number'), setError(null))}>
          {t.amount.back}
        </button>
        <button
          type="button"
          class="btn btn-primary btn-big"
          disabled={!canRequest}
          aria-busy={busy}
          onClick={() => request(false)}
        >
          {busy ? t.amount.requesting : t.amount.request}
        </button>
      </div>
      <Confirm
        open={confirmLarge}
        title={t.amount.confirmTitle}
        yes={t.amount.confirmYes}
        no={t.amount.confirmNo}
        onYes={() => request(true)}
        onNo={() => setConfirmLarge(false)}
      >
        <p>{t.amount.confirmBody(kes(Number(amount || 0)))}</p>
      </Confirm>
    </main>
  );
}

function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const OPEN = new Set(['requesting', 'pending']);
/** After this long without the gateway's answer the screen says plainly that it cannot be reached. */
const UNCLEAR_AFTER_MS = 8000;

/** The status screen. Everything it says comes from the sale's real state on the server. */
export function SaleStatus(props: { id: string; online: boolean }) {
  const [sale, setSale] = useState<Sale | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'retry' | 'void' | 'manual' | null>(null);
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  const skew = useRef(0);
  const announced = useRef<string>('');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const now = useNow(500);

  const load = useCallback(async () => {
    try {
      const s = await api<Sale>('GET', `/api/sales/${props.id}`, undefined, { background: true });
      skew.current = Date.parse(s.server_now) - Date.now();
      setSale(s);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [props.id]);

  useEffect(() => {
    load();
  }, [load]);
  const open = sale ? OPEN.has(sale.status) : true;
  useInterval(load, open && props.online ? 1500 : null);

  const stateKey = sale ? `${sale.status}:${sale.confirming}` : '';
  useEffect(() => {
    if (!sale || announced.current === stateKey) return;
    const first = announced.current === '';
    announced.current = stateKey;
    // The change is announced by the live region; focus is not moved so a screen reader user is not thrown.
    if (sale.status === 'succeeded' && !first && cueEnabled()) playPaidCue();
  }, [stateKey, sale]);

  const act = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const s = await api<Sale>('POST', `/api/sales/${props.id}/${path}`, body);
      setSale(s);
      setDialog(null);
      setReason('');
      setAck(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!sale) {
    return (
      <main id="main" class="screen">
        <p role="status">{error ?? '…'}</p>
      </main>
    );
  }

  const remaining = sale.expires_at ? Date.parse(sale.expires_at) - (now + skew.current) : null;
  const elapsed = now + skew.current - Date.parse(sale.created_at);
  const st = t.status;
  let title: string;
  let body: string;
  let tone: 'wait' | 'ok' | 'bad' | 'warn' | 'plain';
  // Still `requesting` after a while: the gateway has not clearly answered. Say so; never claim paid or failed.
  const unclear = sale.status === 'requesting' && elapsed > UNCLEAR_AFTER_MS;
  const giveUpIn = sale.delivery ? Date.parse(sale.delivery.give_up_at) - (now + skew.current) : null;
  switch (sale.status) {
    case 'requesting':
      if (unclear) [title, body, tone] = [st.noAnswer, st.unreachable, 'warn'];
      else [title, body, tone] = [st.requesting, st.requestingBody, 'wait'];
      break;
    case 'pending':
      if (sale.confirming) [title, body, tone] = [st.confirming, st.confirmingBody, 'wait'];
      else [title, body, tone] = [st.waiting, st.waitingBody, 'wait'];
      break;
    case 'succeeded':
      [title, body, tone] = [st.paid, st.paidNote, 'ok'];
      break;
    case 'cancelled':
      [title, body, tone] = [st.cancelled, st.cancelledBody, 'bad'];
      break;
    case 'timed_out':
      [title, body, tone] = [st.timedOut, st.timedOutBody, 'bad'];
      break;
    case 'failed':
      [title, body, tone] = [st.failed, (sale.reason && st.reasons[sale.reason]) || st.failedBody, 'bad'];
      break;
    case 'needs_review':
      [title, body, tone] = [
        st.needsReview,
        sale.flags.includes('gateway_unreachable') ? st.needsReviewUnreachableBody : st.needsReviewBody,
        'warn',
      ];
      break;
    case 'voided':
      [title, body, tone] = [
        st.voided,
        sale.flags.includes('void_while_unconfirmed') ? st.voidedUnconfirmedBody : st.voidedBody,
        'plain',
      ];
      break;
    case 'manual':
      [title, body, tone] = [st.manual, st.manualBody, 'plain'];
      break;
  }
  const showFallback =
    ['failed', 'cancelled', 'timed_out'].includes(sale.status) ||
    (sale.status === 'pending' && !sale.confirming && elapsed > 20_000);

  return (
    <main id="main" class={`screen status status-${tone}`}>
      <div class="status-card" role="region" aria-labelledby="status-title">
        <p class="status-ref mono">
          {st.ref} {sale.ref}
          {sale.attempt > 1 ? ` (prompt ${sale.attempt})` : ''}
        </p>
        <div aria-live="assertive" aria-atomic="true">
          <h1 id="status-title" class="status-title" tabIndex={-1} ref={headingRef}>
            {title}
          </h1>
          <p class="status-body">{body}</p>
        </div>
        {tone === 'wait' && <div class="pulse" aria-hidden="true" />}
        {unclear && (
          <p class="countdown mono" aria-live="off">
            {st.tryingFor(fmtCountdown(elapsed), fmtCountdown(giveUpIn ?? 0))}
            {sale.delivery?.last_try_at && (
              <>
                <br />
                {st.lastTry(timeOf(sale.delivery.last_try_at))}
              </>
            )}
          </p>
        )}
        {sale.status === 'pending' && !sale.confirming && remaining !== null && (
          <p class="countdown mono" aria-live="off">
            {remaining > 0 ? st.expiresIn(fmtCountdown(remaining)) : st.pastDeadline}
          </p>
        )}
        <dl class="receipt">
          <div>
            <dt>{st.amount}</dt>
            <dd>
              <Money value={sale.amount} size={sale.status === 'succeeded' ? 'xl' : 'lg'} />
            </dd>
          </div>
          <div>
            <dt>{st.customer}</dt>
            <dd class="mono">{sale.phone_masked}</dd>
          </div>
          {sale.status === 'succeeded' && sale.receipt && (
            <div>
              <dt>{st.receipt}</dt>
              <dd class="mono receipt-no">{sale.receipt}</dd>
            </div>
          )}
          <div>
            <dt>{st.time}</dt>
            <dd class="mono">{timeOf(sale.settled_at ?? sale.created_at)}</dd>
          </div>
        </dl>
        {sale.result_desc && ['failed', 'cancelled', 'timed_out'].includes(sale.status) && (
          <p class="small muted">{st.gatewaySaid(sale.result_desc)}</p>
        )}
        {sale.manual_reason && <p class="small">{sale.manual_reason}</p>}
        {sale.attention.length > 0 && (
          <div class="attention-box">
            <h2>{st.attention}</h2>
            <ul>
              {sale.attention.map((a) => (
                <li key={a}>{t.attention[a] ?? a}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {showFallback && (
        <section class="fallback" aria-labelledby="fallback-title">
          <h2 id="fallback-title">{st.fallbackTitle}</h2>
          <p>
            {sale.fallback
              ? st.fallbackBody(sale.fallback.kind, sale.fallback.number, sale.fallback.account)
              : st.fallbackNone}
          </p>
        </section>
      )}

      <ErrorNote error={error} />
      <div class="actions actions-stack">
        {unclear && (
          <button
            type="button"
            class="btn btn-primary btn-big"
            disabled={busy || !props.online}
            onClick={() => act('resend', {})}
          >
            {st.retryNow}
          </button>
        )}
        {sale.actions.retry && (
          <button
            type="button"
            class="btn btn-primary btn-big"
            disabled={busy || !props.online}
            onClick={() => (sale.retry_needs_warning ? setDialog('retry') : act('retry', { retry_key: newKey() }))}
          >
            {st.retry}
          </button>
        )}
        {sale.actions.manual && (
          <button type="button" class="btn btn-quiet" disabled={busy} onClick={() => setDialog('manual')}>
            {st.markManual}
          </button>
        )}
        {sale.actions.void && (
          <button type="button" class="btn btn-quiet btn-danger-text" disabled={busy} onClick={() => setDialog('void')}>
            {st.cancelSale}
          </button>
        )}
        {!open && (
          <>
            <button type="button" class="btn btn-primary" onClick={() => go('/sale/new')}>
              {st.newSale}
            </button>
            <button type="button" class="btn btn-quiet" onClick={() => go('/')}>
              {st.home}
            </button>
          </>
        )}
      </div>

      <Confirm
        open={dialog === 'retry'}
        title={st.retry}
        yes={st.retryConfirm}
        no={st.keep}
        onYes={() => act('retry', { retry_key: newKey() })}
        onNo={() => setDialog(null)}
      >
        <p>{st.retryTimedOutWarning}</p>
      </Confirm>
      <Confirm
        open={dialog === 'void'}
        title={st.cancelConfirm}
        yes={st.cancelYes}
        no={st.keep}
        danger
        onYes={() => act('void', {})}
        onNo={() => setDialog(null)}
      >
        {sale.void_warning === 'request_may_have_reached_gateway' && <p>{st.cancelUnsentWarning}</p>}
        {sale.void_warning === 'prompt_may_be_open' && <p>{st.cancelPendingWarning}</p>}
      </Confirm>
      <Confirm
        open={dialog === 'manual'}
        title={st.markManual}
        yes={st.manualSave}
        no={st.keep}
        onYes={() => {
          if (reason.trim().length < 3) {
            setError(st.manualReason);
            return;
          }
          act('manual', { reason: reason.trim(), ack_pending: ack });
        }}
        onNo={() => setDialog(null)}
      >
        <p>{st.manualBody}</p>
        <label class="field">
          {st.manualReason}
          <input
            value={reason}
            maxLength={120}
            required
            onInput={(e) => setReason((e.target as HTMLInputElement).value)}
          />
        </label>
        {sale.status === 'pending' && (
          <label class="check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck((e.target as HTMLInputElement).checked)} />
            <span>{st.manualAck}</span>
          </label>
        )}
        <ErrorNote error={dialog === 'manual' ? error : null} />
      </Confirm>
    </main>
  );
}
