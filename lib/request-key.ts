// Request keys for duplicate protection.
//
// send_order() and record_payment() take a key (a random UUID).  The
// database remembers the result for each key, so if the same request reaches
// it twice (a double tap, or the app retrying after Wi-Fi drops before the
// answer came back) the second call returns the first result instead of
// creating a second order or a second payment.
//
// Make one key per attempt the user intends ("send this cart", "take this
// payment") and keep it until that attempt succeeds.

export function newRequestKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Older tablets: RFC 4122 v4 from getRandomValues / Math.random.
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
