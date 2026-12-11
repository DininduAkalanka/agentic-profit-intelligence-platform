import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { z } from 'zod';

export type Identity = { issuer: string; subject: string; verifiedEmail: string };
export function sessionVerifier(issuer: string, audience: string, jwks: JSONWebKeySet) {
  if (!issuer || !audience || !jwks.keys.length || jwks.keys.some(key =>
    key.kty !== 'EC' || key.crv !== 'P-256' || 'd' in key || !key.x || !key.y)) {
    throw Object.assign(new Error('Invalid public session verification settings'), { code: 'invalid_session_settings' });
  }
  const keys = createLocalJWKSet(jwks);
  return async (authorization?: string): Promise<Identity> => {
    if (!authorization || authorization.length > 8192 || !authorization.startsWith('Bearer ')) {
      throw new Error('Invalid session');
    }
    const { payload } = await jwtVerify(authorization.slice(7), keys, {
      algorithms: ['ES256'], issuer, audience, requiredClaims: ['exp', 'sub', 'iss', 'aud'],
    });
    const subject = z.uuid().parse(payload.sub).toLowerCase();
    const email = z.email().max(254).safeParse(payload.email);
    return { subject, issuer, verifiedEmail: payload.email_verified === true && email.success ? email.data.trim().toLowerCase() : '' };
  };
}
