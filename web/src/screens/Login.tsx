import { useCallback, useState } from 'preact/hooks';
import { api, type Boot, type Shop, type User } from '../api';
import { t } from '../strings';
import { ErrorNote, Keypad, errorText } from '../ui';

/** A 6-dot PIN entry on the keypad. Calls onPin when six digits are in. */
export function PinPad(props: { label: string; busy: boolean; onPin: (pin: string) => void }) {
  const [pin, setPin] = useState('');
  const add = useCallback(
    (d: string) => {
      if (props.busy) return;
      setPin((p) => {
        if (p.length >= 6) return p;
        const next = p + d;
        if (next.length === 6) setTimeout(() => (props.onPin(next), setPin('')), 0);
        return next;
      });
    },
    [props.busy, props.onPin],
  );
  const back = useCallback(() => setPin((p) => p.slice(0, -1)), []);
  return (
    <div class="pinpad">
      <p class="pin-dots" aria-live="polite" aria-label={`${props.label}: ${pin.length} of 6 digits entered`}>
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} class={i < pin.length ? 'dot dot-on' : 'dot'} aria-hidden="true" />
        ))}
      </p>
      <Keypad label={props.label} onDigit={add} onBackspace={back} disabled={props.busy} />
    </div>
  );
}

export function Login(props: { boot: Boot; onSignedIn: (u: User, s: Shop) => void }) {
  const [who, setWho] = useState<(User & { demo_pin?: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback(
    async (pin: string) => {
      if (!who) return;
      setBusy(true);
      setError(null);
      try {
        const r = await api<{ user: User; shop: Shop }>(
          'POST',
          '/api/auth/login',
          { user_id: who.id, pin },
          { quietAuth: true },
        );
        props.onSignedIn(r.user, r.shop);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    [who, props.onSignedIn],
  );

  if (!who) {
    return (
      <main id="main" class="screen">
        <h1 class="screen-title">{t.login.title}</h1>
        {props.boot.shop && <p class="muted">{props.boot.shop.name}</p>}
        <ul class="people">
          {props.boot.login_users.map((u) => (
            <li key={u.id}>
              <button type="button" class="person" onClick={() => (setWho(u), setError(null))}>
                <span class="person-name">{u.name}</span>
                {u.role === 'owner' && <span class="person-role">{t.login.owner}</span>}
              </button>
            </li>
          ))}
        </ul>
        {props.boot.app.demo && props.boot.login_users.some((u) => u.demo_pin) && (
          <section class="demo-pins" aria-labelledby="demo-pins-title">
            <h2 id="demo-pins-title">{t.login.demoPins}</h2>
            <dl>
              {props.boot.login_users
                .filter((u) => u.demo_pin)
                .map((u) => (
                  <div key={u.id}>
                    <dt>{u.name}</dt>
                    <dd class="mono">{u.demo_pin}</dd>
                  </div>
                ))}
            </dl>
          </section>
        )}
      </main>
    );
  }
  return (
    <main id="main" class="screen">
      <h1 class="screen-title">{t.login.pinFor(who.name)}</h1>
      <p class="muted">{busy ? t.login.signingIn : t.login.enterPin}</p>
      <ErrorNote error={error} />
      <PinPad label={t.login.enterPin} busy={busy} onPin={submit} />
      <button type="button" class="btn btn-quiet btn-block" onClick={() => (setWho(null), setError(null))}>
        {t.login.back}
      </button>
    </main>
  );
}

export function Lock(props: { user: User; onUnlocked: (u: User, s: Shop) => void; onSignOut: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = useCallback(
    async (pin: string) => {
      setBusy(true);
      setError(null);
      try {
        const r = await api<{ user: User; shop: Shop }>('POST', '/api/auth/unlock', { pin }, { quietAuth: true });
        props.onUnlocked(r.user, r.shop);
      } catch (e) {
        setError(errorText(e));
        if (e && (e as { code?: string }).code === 'unauthenticated') props.onSignOut();
        if (e && (e as { code?: string }).code === 'locked') props.onSignOut();
      } finally {
        setBusy(false);
      }
    },
    [props.onUnlocked, props.onSignOut],
  );
  return (
    <main id="main" class="screen">
      <h1 class="screen-title">{t.lock.title}</h1>
      <p class="muted">{t.lock.body(props.user.name)}</p>
      <ErrorNote error={error} />
      <PinPad label={t.login.enterPin} busy={busy} onPin={submit} />
      <button type="button" class="btn btn-quiet btn-block" onClick={props.onSignOut}>
        {t.lock.switchUser}
      </button>
    </main>
  );
}

export function Setup(props: { onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    setError(null);
    try {
      await api('POST', '/api/setup', {
        setup_token: f.get('code'),
        shop_name: f.get('shop'),
        owner_name: f.get('owner'),
        pin: f.get('pin'),
      });
      setDone(true);
      setTimeout(props.onDone, 1200);
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <main id="main" class="screen">
      <h1 class="screen-title">{t.setup.title}</h1>
      <p class="muted">{t.setup.intro}</p>
      {done ? (
        <p role="status">{t.setup.done}</p>
      ) : (
        <form class="form" onSubmit={submit}>
          <label>
            {t.setup.code}
            <input name="code" required autocomplete="off" />
          </label>
          <label>
            {t.setup.shopName}
            <input name="shop" required maxLength={60} />
          </label>
          <label>
            {t.setup.ownerName}
            <input name="owner" required maxLength={40} />
          </label>
          <label>
            {t.setup.pin}
            <input name="pin" required inputMode="numeric" pattern="\d{6}" maxLength={6} autocomplete="new-password" />
          </label>
          <ErrorNote error={error} />
          <button class="btn btn-primary btn-block">{t.setup.submit}</button>
        </form>
      )}
    </main>
  );
}
