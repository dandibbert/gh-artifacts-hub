import { describe, expect, it } from 'vitest';
import { createSessionToken, verifyPassword, verifySessionToken } from '../src/auth';

describe('auth helpers', () => {
  const env = { APP_PASSWORD: 'super-secret-password-123' };

  it('verifies passwords accurately', async () => {
    expect(await verifyPassword('super-secret-password-123', env.APP_PASSWORD)).toBe(true);
    expect(await verifyPassword('wrong-password', env.APP_PASSWORD)).toBe(false);
    expect(await verifyPassword('', env.APP_PASSWORD)).toBe(false);
  });

  it('creates and verifies HMAC-signed session tokens and rejects tampered or expired ones', async () => {
    const now = 1_700_000_000_000;
    const token = await createSessionToken(env, now);

    expect(await verifySessionToken(token, env, now + 1000)).toBe(true);

    // Tampered payload
    const [payload, sig] = token.split('.');
    expect(await verifySessionToken(`${payload}x.${sig}`, env, now + 1000)).toBe(false);

    // Wrong password / secret rotation invalidates old sessions
    expect(await verifySessionToken(token, { APP_PASSWORD: 'rotated-password' }, now + 1000)).toBe(false);

    // Expired after 31 days
    const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000;
    expect(await verifySessionToken(token, env, now + thirtyOneDaysMs)).toBe(false);
  });
});
