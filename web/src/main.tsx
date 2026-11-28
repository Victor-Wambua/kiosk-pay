import { render } from 'preact';
import { App } from './app';
import { t } from './strings';
import { showUpdateBanner, watchForUpdate } from './swUpdate';
import './styles.css';

render(<App />, document.getElementById('app')!);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker
    .register('./sw.js')
    .then((registration) => {
      watchForUpdate(navigator.serviceWorker, registration, () => {
        showUpdateBanner(document, () => location.reload(), {
          message: t.banner.updateReady,
          reload: t.banner.reload,
          later: t.banner.notNow,
        });
      });
    })
    .catch(() => undefined);
}
