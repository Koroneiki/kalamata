import { steamIdSchema } from '../types/schemas.ts'

export function steamDbHistoryCaptureScript(
  appId: number,
  captureToken: string,
) {
  const path = `/app/${steamIdSchema.parse(appId)}/history/`
  const url = `https://steamdb.info${path}?filterkey=2`
  // This runs in the sandboxed remote page, not in Kalamata's privileged webview.
  return `(() => {
    // Keep the host-issued capability in this closure and do not set up any
    // callbacks on verification/login documents or subframes.
    const page = window.location;
    if (window !== window.top || page.origin !== 'https://steamdb.info' ||
        page.pathname !== ${JSON.stringify(path)}) return;
    const captureToken = ${JSON.stringify(captureToken)};
    let sent = false;
    const capture = () => {
      if (sent || document.readyState !== 'complete' || location.origin !== 'https://steamdb.info' ||
          location.pathname !== ${JSON.stringify(path)}) return;
      const canonical = document.querySelector('link[rel="canonical"]');
      if (canonical?.getAttribute('href') !== ${JSON.stringify(`https://steamdb.info${path}`)}) return;
      const load = document.querySelector('#js-history-load');
      // SteamDB's OpenID return URL drops the filter query. Restore it after login.
      if (location.search === '' && load) {
        sent = true;
        observer.disconnect();
        location.replace(${JSON.stringify(url)});
        return;
      }
      if (location.search !== '?filterkey=2') return;
      // History arrives via AJAX after window.load; panels alone are not a completion signal.
      const loading = document.querySelector('#js-history-loading');
      if (!load || load.disabled || load.classList.contains('app-history-loading')) return;
      const controls = load.parentElement;
      // SteamDB also hides these controls on errors, but leaves the button busy then.
      // An empty final batch can leave the spinner visible inside the hidden controls.
      if (!controls || (!controls.hidden && !loading?.hidden)) return;
      const signIn = document.querySelector('#js-history-signin');
      if (signIn && !signIn.hidden) return;
      const history = document.querySelector('.history-container');
      const panels = history?.querySelectorAll('.panel-history[data-changeid]');
      if (!panels?.length || [...panels].some(panel => !panel.querySelector(':scope > ul.app-history'))) return;
      // Use the site's own cursor and batch merging; scrolling stops auto-loading early.
      if (!controls.hidden) {
        if (!load.hidden) load.click();
        return;
      }
      const source = document.querySelector('#js-skip-main')?.cloneNode(true);
      // Saved-browser HTML resolves this link; DOM outerHTML otherwise only contains '#main'.
      if (source?.getAttribute('href')) source.setAttribute('href', new URL(source.getAttribute('href'), location.href).href);
      const revision = document.querySelector('a[href="/faq/#changenumber"], a[href="https://steamdb.info/faq/#changenumber"]')?.closest('tr')?.cloneNode(true);
      revision?.querySelector('a[href="/faq/#changenumber"]')?.setAttribute('href', 'https://steamdb.info/faq/#changenumber');
      // Only export history and its provenance, not account UI, scripts or cookies.
      const html = '<!doctype html><html><head>' + canonical.outerHTML + '</head><body>' +
        (source?.outerHTML ?? '') + (revision ? '<table>' + revision.outerHTML + '</table>' : '') +
        history.outerHTML + '</body></html>';
      sent = true;
      observer.disconnect();
      window.__electrobunSendToHost({ type: 'steamdb-history', captureToken, url: location.origin + location.pathname + location.search, html });
    };
    const observer = new MutationObserver(capture);
    observer.observe(document, { childList: true, subtree: true, attributes: true });
    window.addEventListener('load', capture, { once: true });
    capture();
  })();`
}
