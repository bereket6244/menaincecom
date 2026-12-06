const RETURN_KEY = 'mena_auth_return_to';
const RETURN_TTL_MS = 15 * 60_000;

// Telegram on a new device hands off to the Telegram app, which often opens the
// callback in a new tab or window. sessionStorage belongs to one tab, so the
// return address was lost and people landed on the catalog instead of going
// back to where they started (the dashboard). localStorage is shared by tabs.
function storeReturn(target: string) {
  try { localStorage.setItem(RETURN_KEY, JSON.stringify({ target, at: Date.now() })); } catch { /* ignore */ }
}

function storedReturn(): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(RETURN_KEY) || 'null');
    if (saved && Date.now() - Number(saved.at) < RETURN_TTL_MS) return safeAuthReturn(saved.target);
  } catch { /* ignore */ }
  return null;
}

function clearReturn() {
  try { localStorage.removeItem(RETURN_KEY); } catch { /* ignore */ }
  try { sessionStorage.removeItem(RETURN_KEY); } catch { /* ignore */ }
}
const appBase = import.meta.env.BASE_URL.replace(/\/$/, '');
const fallback = `${appBase}/catalog` || '/catalog';

export function safeAuthReturn(candidate?: string | null): string | null {
  if (!candidate) return null;
  try {
    const url = new URL(candidate, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    const target = `${url.pathname}${url.search}${url.hash}`;
    if (
      url.pathname === `${appBase}/login`
      || url.pathname === `${appBase}/account`
      || url.pathname === `${appBase}/auth/telegram/callback`
    ) return null;
    return target;
  } catch {
    return null;
  }
}

export function currentReturnTarget(location: { pathname: string; search: string; hash: string }) {
  return safeAuthReturn(`${appBase}${location.pathname}${location.search}${location.hash}`) || fallback;
}

export function loginRoute(returnTo: string) {
  return `/login?returnTo=${encodeURIComponent(returnTo)}`;
}

export function rememberAuthReturn(candidate?: string | null) {
  const target = safeAuthReturn(candidate);
  if (target) storeReturn(target);
  return target;
}

export function requestedAuthReturn(candidate?: string | null) {
  const fromRequest = rememberAuthReturn(candidate);
  if (fromRequest) return fromRequest;
  const stored = storedReturn();
  if (stored) return stored;
  const referrer = safeAuthReturn(document.referrer);
  if (referrer) {
    storeReturn(referrer);
    return referrer;
  }
  return fallback;
}

export function returnAfterAuth(candidate?: string | null) {
  const target = safeAuthReturn(candidate) || storedReturn() || fallback;
  clearReturn();
  window.location.replace(target);
}
