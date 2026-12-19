/**
 * Hashing helpers built on Bun's native SHA-256/HMAC. No custom cryptography:
 * high-entropy random codes are stored as SHA-256 digests; ticket codes are
 * derived with HMAC-SHA-256 so the pass can be re-displayed without storing it.
 */
import { Redacted } from 'effect';
import { encodeBase32, TICKET_LENGTH } from '../domain/codes';

export function sha256Hex(value: string): string {
  return new Bun.CryptoHasher('sha256').update(value).digest('hex');
}

/** Domain-separated digest for stored invitation codes and session tokens. */
export function secretDigest(purpose: 'invitation' | 'session' | 'ticket', value: string): string {
  return sha256Hex(`forumkit-mvp:${purpose}:${value}`);
}

export function deriveTicketCode(secret: Redacted.Redacted<string>, ticketId: string): string {
  const mac = new Bun.CryptoHasher('sha256', Redacted.value(secret))
    .update(`forumkit-mvp:ticket:v1:${ticketId}`)
    .digest();
  return encodeBase32(new Uint8Array(mac), TICKET_LENGTH);
}

export function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}
