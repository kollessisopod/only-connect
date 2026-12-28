/** A full-page navigation selects a host; React navigation keeps that host in the URL. */
export const sessionId = new URLSearchParams(window.location.search).get('session');
export const sessionKey = (key: string) => `${key}${sessionId ? `.${sessionId}` : ''}`;
export function sessionPath(path: string, id = sessionId): string {
  if (!id) return path;
  const url = new URL(path, window.location.origin);
  url.searchParams.set('session', id);
  return `${url.pathname}${url.search}${url.hash}`;
}
export function entryToken(): string | null {
  return localStorage.getItem(sessionKey('oc.admin.token')) ?? localStorage.getItem(sessionKey('oc.entry.token'));
}
export function sessionHeaders(): Record<string, string> {
  return sessionId ? { 'X-Session-Id': sessionId } : {};
}
export const ENTRY_UNAUTHORIZED = 'oc:entryUnauthorized';
