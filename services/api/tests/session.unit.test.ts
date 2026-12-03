import { generateKeyPairSync } from 'node:crypto';
import { SignJWT } from 'jose';
import { expect, it } from 'vitest';
import { sessionVerifier } from '../src/tenancy/session.js';

it('requires a signed, current access token for the configured issuer and audience', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const verify = sessionVerifier('https://issuer.example.test', 'authenticated', { keys: [
    { ...publicKey.export({ format: 'jwk' }), kid: 'local', alg: 'ES256' },
  ] });
  const now = Math.floor(Date.now() / 1000);
  const subject = '10000000-0000-4000-8000-000000000001';
  const token = (issuer: string, audience: string, expiry: number, signingKey = privateKey) =>
    new SignJWT({ email: 'user@example.test', email_verified: true }).setSubject(subject)
      .setIssuer(issuer).setAudience(audience).setExpirationTime(expiry)
      .setProtectedHeader({ alg: 'ES256', kid: 'local' }).sign(signingKey);
  const issuer = 'https://issuer.example.test';
  await expect(verify('Bearer ' + await token(issuer, 'authenticated', now + 60))).resolves.toMatchObject({ subject, issuer });
  for (const raw of [undefined, 'Bearer invalid', 'Bearer ' + await token(issuer,'authenticated',now+60,generateKeyPairSync('ec',{ namedCurve:'P-256' }).privateKey), 'Bearer ' + await token(issuer, 'wrong', now + 60),
    'Bearer ' + await token('https://other.example.test', 'authenticated', now + 60),
    'Bearer ' + await token(issuer, 'authenticated', now - 20)]) await expect(verify(raw)).rejects.toThrow();
});
