/**
 * Opaque, high-entropy codes for invitations and admission tickets.
 * Crockford Base32 (no I, L, O, U) keeps codes readable and typeable.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 20 symbols × 5 bits = 100 bits of entropy. */
export const INVITATION_LENGTH = 20;
/** 25 symbols × 5 bits = 125 bits of entropy. */
export const TICKET_LENGTH = 25;
export const TICKET_QR_PREFIX = 'FKT1:';

export function encodeBase32(bytes: Uint8Array, length: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return out;
}

export function randomCode(length = INVITATION_LENGTH): string {
  const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil((length * 5) / 8)));
  return encodeBase32(bytes, length);
}

export function groupCode(code: string, size = 4): string {
  return code.match(new RegExp(`.{1,${size}}`, 'g'))?.join('-') ?? code;
}

/**
 * Normalizes user input: case-insensitive, ignores spaces and dashes, maps the
 * commonly confused letters O→0 and I/L→1. Returns null for malformed input.
 */
export function normalizeCode(input: string, length: number): string | null {
  if (input.length > 80) return null;
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (cleaned.length !== length) return null;
  for (const ch of cleaned) if (!ALPHABET.includes(ch)) return null;
  return cleaned;
}

/** Accepts either the raw QR payload (`FKT1:<code>`) or a typed ticket code. */
export function normalizeTicketInput(input: string): string | null {
  const trimmed = input.trim();
  const body = trimmed.toUpperCase().startsWith(TICKET_QR_PREFIX)
    ? trimmed.slice(TICKET_QR_PREFIX.length)
    : trimmed;
  return normalizeCode(body, TICKET_LENGTH);
}

export function codeHint(code: string): string {
  return code.slice(-4);
}

/**
 * Invitation link. The token sits in the URL fragment, which browsers never
 * send to the server, so it cannot end up in access logs or Referer headers;
 * the /einladung page removes it from the address bar before redeeming it.
 */
export function invitationLink(origin: string, code: string): string {
  return `${origin}/einladung#${code}`;
}
