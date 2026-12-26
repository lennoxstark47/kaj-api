import { createHmac, timingSafeEqual } from 'node:crypto';

/** Whether GitHub sent exactly these bytes. The header is X-Hub-Signature-256. */
export function signatureFits(secret: string, body: Buffer, header: string | undefined) {
  const sent = /^sha256=([0-9a-f]{64})$/.exec(header ?? '')?.[1];
  if (!sent) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  // Takes the same time however much of it is right.
  return timingSafeEqual(expected, Buffer.from(sent, 'hex'));
}
