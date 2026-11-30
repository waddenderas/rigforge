// EVE SSO v2 – Authorization Code flow with PKCE (no client secret, safe for static hosting).
import { CLIENT_ID, CALLBACK_URL, SCOPES } from './config.js';

const SSO = 'https://login.eveonline.com/v2/oauth';
const STORE_KEY = 'rigforge.session';

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

function decodeJwt(token) {
  const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  const json = decodeURIComponent(atob(part).split('').map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
  return JSON.parse(json);
}

export const isConfigured = () => !!CLIENT_ID;

export async function login() {
  const verifier = randomString(32);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = randomString(16);
  sessionStorage.setItem('rigforge.pkce', JSON.stringify({ verifier, state }));
  const q = new URLSearchParams({
    response_type: 'code',
    redirect_uri: CALLBACK_URL,
    client_id: CLIENT_ID,
    scope: SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  location.assign(`${SSO}/authorize/?${q}`);
}

async function tokenRequest(params) {
  const res = await fetch(`${SSO}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  if (!res.ok) throw new Error(`SSO token request failed (${res.status})`);
  const tok = await res.json();
  const claims = decodeJwt(tok.access_token);
  const session = {
    access: tok.access_token,
    refresh: tok.refresh_token,
    expires: Date.now() + (tok.expires_in - 30) * 1000,
    characterId: parseInt(String(claims.sub).split(':').pop(), 10),
    characterName: claims.name,
    scopes: [].concat(claims.scp || []),
  };
  localStorage.setItem(STORE_KEY, JSON.stringify(session));
  return session;
}

/** Call on page load. Completes an SSO redirect if one is in the URL. */
export async function handleCallback() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  if (!code) return null;
  const saved = JSON.parse(sessionStorage.getItem('rigforge.pkce') || 'null');
  history.replaceState(null, '', CALLBACK_URL.startsWith(location.origin) ? location.pathname : '/');
  sessionStorage.removeItem('rigforge.pkce');
  if (!saved || saved.state !== params.get('state')) throw new Error('SSO state mismatch – please try logging in again.');
  return tokenRequest({ grant_type: 'authorization_code', code, code_verifier: saved.verifier });
}

export function getSession() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { return null; }
}

/** Returns a valid access token, refreshing it if needed. */
export async function getToken() {
  const s = getSession();
  if (!s) return null;
  if (Date.now() < s.expires) return s.access;
  try {
    const n = await tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refresh });
    return n.access;
  } catch (e) {
    logout();
    throw e;
  }
}

export function logout() { localStorage.removeItem(STORE_KEY); }
