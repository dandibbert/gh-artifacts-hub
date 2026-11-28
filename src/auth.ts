import type { Env } from './types';

const COOKIE_NAME = 'ghhub_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 天

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(input: string): Uint8Array | null {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const binary = atob(normalized + pad);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return new Uint8Array(digest);
}

/**
 * 常量时间比较密码（先哈希再逐字节异或），防止长度或时序侧信道泄露。
 */
export async function verifyPassword(input: string, expected: string): Promise<boolean> {
  if (!expected || !input) return false;
  const [a, b] = await Promise.all([sha256Bytes(input), sha256Bytes(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function getSigningKey(secretMaterial: string): Promise<CryptoKey> {
  const keyBytes = await sha256Bytes(`gh-artifacts-hub:v1:${secretMaterial}`);
  return crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function getSecretMaterial(env: Pick<Env, 'APP_PASSWORD' | 'SESSION_SECRET'>): string {
  return env.SESSION_SECRET || env.APP_PASSWORD;
}

export async function createSessionToken(
  env: Pick<Env, 'APP_PASSWORD' | 'SESSION_SECRET'>,
  nowMs = Date.now()
): Promise<string> {
  const exp = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const payloadObj = { exp, nonce: toBase64Url(nonceBytes) };
  const payload = toBase64Url(encoder.encode(JSON.stringify(payloadObj)));
  const key = await getSigningKey(getSecretMaterial(env));
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  const sig = toBase64Url(new Uint8Array(sigBuf));
  return `${payload}.${sig}`;
}

export async function verifySessionToken(
  token: string,
  env: Pick<Env, 'APP_PASSWORD' | 'SESSION_SECRET'>,
  nowMs = Date.now()
): Promise<boolean> {
  if (!token || !env.APP_PASSWORD) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const sigBytes = fromBase64Url(sig);
  if (!sigBytes) return false;

  const key = await getSigningKey(getSecretMaterial(env));
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(payload));
  if (!valid) return false;

  const payloadBytes = fromBase64Url(payload);
  if (!payloadBytes) return false;

  try {
    const parsed = JSON.parse(decoder.decode(payloadBytes)) as { exp?: number };
    return typeof parsed.exp === 'number' && parsed.exp > Math.floor(nowMs / 1000);
  } catch {
    return false;
  }
}

export function extractSessionCookie(request: Request): string | null {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    if (name === COOKIE_NAME) {
      return pair.slice(idx + 1).trim();
    }
  }
  return null;
}

export async function isAuthenticated(request: Request, env: Env): Promise<boolean> {
  const token = extractSessionCookie(request);
  if (!token) return false;
  return verifySessionToken(token, env);
}

export function buildSessionCookieHeader(token: string, requestUrl: string): string {
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildLogoutCookieHeader(requestUrl: string): string {
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
