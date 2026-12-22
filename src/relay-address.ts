import { z } from 'zod';

// The final pipe states the normalized form, so response schemas can describe it.
export const relayPhone = z.string().regex(/^\+?[1-9][0-9]{7,14}$/).transform(value => value.startsWith('+') ? value : `+${value}`)
  .pipe(z.string().regex(/^\+[1-9][0-9]{7,14}$/));
export const relayAddress = z.string().regex(/^[0-9]{1,30}@(?:lid|s\.whatsapp\.net)$/);
const phoneAddress = z.string().regex(/^[1-9][0-9]{7,14}(?::[0-9]+)?@s\.whatsapp\.net$/);
export function phoneFromWhatsApp(value: unknown) {
  if (!phoneAddress.safeParse(value).success || typeof value !== 'string') return undefined;
  return relayPhone.safeParse(value.split(/[:@]/)[0]).data;
}

// Only call this on metadata from the active WhatsApp socket, never on
// addresses supplied by the operator, chat text, quoted messages or archive.
export function senderPhone(address: string, alternate?: string | null) {
  const direct = phoneFromWhatsApp(address);
  const paired = phoneFromWhatsApp(alternate);
  if (direct) return paired && paired !== direct ? undefined : direct;
  return relayAddress.safeParse(address).success && address.endsWith('@lid') ? paired : undefined;
}
