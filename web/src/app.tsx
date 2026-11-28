import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, onAuthProblem, type Boot, type Insights, type Sale, type Shop, type User } from './api';
import { cueEnabled, setCue } from './cue';
import { go, useRoute } from './router';
import { Dashboard, clearDashCache } from './screens/Dashboard';
import { Lock, Login, Setup } from './screens/Login';
import { OwnerScreen, SalesList } from './screens/Owner';
import { NewSale, SaleStatus } from './screens/Sale';
import { t } from './strings';
import { Money, errorText, useOnline } from './ui';

function Banners(props: { boot: Boot | null; online: boolean }) {
  const kind = props.boot?.app.gateway_kind;
  return (
    <>
      {kind === 'mock' && props.boot?.app.demo && <p class="banner banner-demo">{t.banner.mock}</p>}
      {kind === 'sandbox' && (
        <p class="banner banner-strong" role="note">
          {t.banner.sandbox}
        </p>
      )}
      {kind === 'unknown' && (
        <p class="banner banner-strong" role="alert">
          {t.banner.unknown}
        </p>
      )}
      {!props.online && (
        <p class="banner banner-offline" role="status">
          {t.banner.offline}
        </p>
      )}
    </>
  );
}

function Home(props: { user: User; online: boolean }) {
  const [today, setToday] = useState<Insights | null>(null);
  const [active, setActive] = useState<Sale | null>(null);
  const [cue, setCueState] = useState(cueEnabled());
  useEffect(() => {
    api<Insights>('GET', '/api/insights?scope=mine', undefined, { background: true }).then(setToday, () => undefined);
    api<Sale | null>('GET', '/api/sales/active', undefined, { background: true }).then(setActive, () => undefined);
  }, []);
  return (
    <main id="main" class="screen home">
      <h1 class="sr-only">{t.appName}</h1>
      {active && (
        <div class="resume" role="status">
          <span>
            {t.home.resume}: <span class="mono">{active.ref}</span>
          </span>
          <button type="button" class="btn btn-primary btn-small" onClick={() => go(`/sale/${active.id}`)}>
            {t.home.resumeButton}
          </button>
        </div>
      )}
      <button
        type="button"
        class="new-sale"
        onClick={() => go('/sale/new')}
        disabled={!props.online}
        aria-describedby={!props.online ? 'offline-why' : undefined}
      >
        <span class="plus" aria-hidden="true">
          +
        </span>
        {t.home.newSale}
      </button>
      {!props.online && (
        <p id="offline-why" class="small muted center">
          {t.amount.offlineOff}
        </p>
      )}
      <section class="today" aria-labelledby="today-title">
        <h2 id="today-title" class="ledger-label">
          {t.home.todayTotal}
        </h2>
        <p class="ledger-total">
          <Money value={today?.verified.collected_kes ?? 0} size="xl" />
        </p>
        <p class="small muted">
          {t.home.todayNote} · {t.home.paidCount(today?.verified.paid_count ?? 0)}
          {today && today.manual.count > 0
            ? ` · ${t.dash.manual}: KES ${today.manual.amount_kes.toLocaleString('en-KE')}`
            : ''}
        </p>
      </section>
      <label class="check cue">
        <input
          type="checkbox"
          checked={cue}
          onChange={(e) => (
            setCue((e.target as HTMLInputElement).checked),
            setCueState((e.target as HTMLInputElement).checked)
          )}
        />
        <span>{t.home.cue}</span>
      </label>
    </main>
  );
}

function Nav(props: { user: User; path: string; onLock: () => void; onSignOut: () => void }) {
  const items = [
    { href: '/', label: t.nav.home },
    { href: '/dashboard', label: t.nav.dashboard },
    { href: '/sales', label: t.nav.sales },
    ...(props.user.role === 'owner' ? [{ href: '/owner', label: t.nav.owner }] : []),
  ];
  const current = (href: string) =>
    href === '/' ? props.path === '/' || props.path.startsWith('/sale') : props.path.startsWith(href);
  return (
    <nav class="nav" aria-label={t.nav.menu}>
      <ul>
        {items.map((i) => (
          <li key={i.href}>
            <a href={`#${i.href}`} aria-current={current(i.href) ? 'page' : undefined}>
              {i.label}
            </a>
          </li>
        ))}
        <li>
          <button type="button" onClick={props.onLock}>
            {t.nav.lock}
          </button>
        </li>
        <li>
          <button type="button" onClick={props.onSignOut}>
            {t.nav.signOut}
          </button>
        </li>
      </ul>
    </nav>
  );
}

export function App() {
  const [boot, setBoot] = useState<Boot | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [shop, setShop] = useState<Shop | null>(null);
  const [locked, setLocked] = useState(false);
  const online = useOnline();
  const route = useRoute();
  const lastActivity = useRef(Date.now());

  const loadBoot = useCallback(async () => {
    try {
      const b = await api<Boot>('GET', '/api/session', undefined, { quietAuth: true });
      setBoot(b);
      setBootError(null);
      if (b.session) {
        setUser(b.session.user);
        setLocked(b.session.locked);
        if (b.session.shop) setShop(b.session.shop);
      } else {
        setUser(null);
        setShop(null);
        setLocked(false);
      }
    } catch (e) {
      setBootError(errorText(e));
    }
  }, []);

  useEffect(() => {
    loadBoot();
  }, [loadBoot]);

  useEffect(() => {
    onAuthProblem({
      unauthenticated: () => {
        setUser(null);
        setShop(null);
        setLocked(false);
        loadBoot();
      },
      locked: () => setLocked(true),
    });
  }, [loadBoot]);

  // Inactivity lock: kiosk phones are shared. The server enforces the same limit.
  useEffect(() => {
    const touch = () => (lastActivity.current = Date.now());
    const events = ['pointerdown', 'keydown'];
    events.forEach((e) => addEventListener(e, touch, { passive: true }));
    return () => events.forEach((e) => removeEventListener(e, touch));
  }, []);
  useEffect(() => {
    if (!user || locked || !boot) return;
    const limit = boot.app.idle_lock_seconds * 1000;
    const id = setInterval(() => {
      // Do not lock in the middle of waiting for a customer: that screen is watched, not touched.
      if (Date.now() - lastActivity.current > limit && !location.hash.startsWith('#/sale/')) {
        setLocked(true);
        api('POST', '/api/auth/lock', {}, { quietAuth: true }).catch(() => undefined);
      }
    }, 5000);
    return () => clearInterval(id);
  }, [user, locked, boot]);

  const signOut = useCallback(async () => {
    try {
      await api('POST', '/api/auth/logout', {}, { quietAuth: true });
    } catch {
      // the session may already be gone
    }
    clearDashCache();
    try {
      sessionStorage.clear();
    } catch {
      // ignore
    }
    setUser(null);
    setShop(null);
    setLocked(false);
    go('/', true);
    loadBoot();
  }, [loadBoot]);

  const lockNow = useCallback(() => {
    setLocked(true);
    api('POST', '/api/auth/lock', {}, { quietAuth: true }).catch(() => undefined);
  }, []);

  const signedIn = (u: User, s: Shop) => {
    lastActivity.current = Date.now();
    setUser(u);
    setShop(s);
    setLocked(false);
  };

  let content;
  if (!boot) {
    content = (
      <main id="main" class="screen">
        <p role="status">{bootError ?? '…'}</p>
        {bootError && (
          <button type="button" class="btn btn-primary" onClick={loadBoot}>
            {t.dash.refresh}
          </button>
        )}
      </main>
    );
  } else if (boot.app.needs_setup && !user) {
    content = boot.app.setup_available ? (
      <Setup onDone={loadBoot} />
    ) : (
      <main class="screen">
        <p>{t.setup.intro}</p>
      </main>
    );
  } else if (!user) {
    content = <Login boot={boot} onSignedIn={signedIn} />;
  } else if (locked || !shop) {
    content = <Lock user={user} onUnlocked={signedIn} onSignOut={signOut} />;
  } else {
    const p = route.path;
    const saleMatch = /^\/sale\/([a-z0-9_]+)$/.exec(p);
    if (p === '/sale/new') content = <NewSale shop={shop} app={boot.app} online={online} />;
    else if (saleMatch) content = <SaleStatus key={saleMatch[1]} id={saleMatch[1]!} online={online} />;
    else if (p === '/dashboard')
      content = (
        <Dashboard
          user={user}
          online={online}
          day={route.query.get('day')}
          scope={route.query.get('scope') === 'mine' ? 'mine' : 'shop'}
        />
      );
    else if (p === '/sales') content = <SalesList day={route.query.get('day')} status={route.query.get('status')} />;
    else if (p === '/owner' && user.role === 'owner') content = <OwnerScreen shop={shop} onShop={setShop} />;
    else content = <Home user={user} online={online} />;
  }

  const showNav = user && !locked && shop && route.path !== '/sale/new';
  return (
    <>
      <a href="#main" class="skip" onClick={(e) => (e.preventDefault(), document.getElementById('main')?.focus())}>
        Skip to content
      </a>
      <Banners boot={boot} online={online} />
      <header class="top">
        <span class="brand">
          <span class="brand-mark" aria-hidden="true" />
          {t.appName}
        </span>
        {shop && user && !locked && (
          <span class="who small">
            {shop.name} · {user.name}
          </span>
        )}
      </header>
      {content}
      {showNav && <Nav user={user} path={route.path} onLock={lockNow} onSignOut={signOut} />}
    </>
  );
}
