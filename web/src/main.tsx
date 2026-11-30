import { createRoot } from 'react-dom/client';
import './mockup.css';
import './app.css';
import './phone.css';
import './themes';
import { phoneLayout, readSession, registerServiceWorker, setLayout, watchInstall } from './pwa';

// /?browser=<task id> and /?document=<file URL> show pop-out windows with the shared drag header.
// The other pages first read the phone session (server/phone.ts): a phone that is not paired gets only the pairing
// screen, and the modules that open /ws/events load after that (dynamic imports).
const page = new URLSearchParams(location.search);
const root = createRoot(document.getElementById('root')!);
watchInstall();
registerServiceWorker();
// ?phone=1 opens the phone layout and ends a saved "desktop layout" choice
if (page.get('phone') === '1') setLayout(null);
async function boot() {
  if (page.has('browser')) { const { BrowserWindowPage } = await import('./components/TaskBrowser'); root.render(<BrowserWindowPage />); return; }
  if (page.has('document')) { const { DocumentWindowPage } = await import('./components/DocumentWindow'); root.render(<DocumentWindowPage />); return; }
  const session = await readSession();
  if (session.via === 'phone' && !session.paired) { const { PairScreen } = await import('./components/PhonePair'); root.render(<PairScreen />); return; }
  if (phoneLayout(session)) { const { PhoneApp } = await import('./components/Phone'); root.render(<PhoneApp session={session} />); return; }
  const { App } = await import('./App');
  root.render(<App />);
}
void boot();
