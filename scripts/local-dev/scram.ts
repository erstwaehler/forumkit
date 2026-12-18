import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

// PostgreSQL SCRAM-SHA-256 verifier, derived exactly as documented in RFC 5802/7677 and the
// PostgreSQL password authentication chapter:
//   SaltedPassword = PBKDF2-HMAC-SHA-256(password, salt, iterations)
//   ClientKey      = HMAC(SaltedPassword, "Client Key")
//   StoredKey      = SHA-256(ClientKey)
//   ServerKey      = HMAC(SaltedPassword, "Server Key")
//   verifier       = SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>   (base64)
// Only Node crypto primitives are used. Correctness is proven by authenticating to a real
// PostgreSQL server with the plaintext password (tests/local-dev/postgres.test.ts).
// A verifier cannot be used to log in, but it enables offline guessing: treat it as sensitive.
const ITERATIONS = 4096;
export function scramVerifier(
  password: string,
  salt: Uint8Array = randomBytes(16),
  iterations = ITERATIONS,
) {
  // Generated credentials are lowercase hex, for which SASLprep is the identity mapping.
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Invalid generated credential');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${Buffer.from(salt).toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}
