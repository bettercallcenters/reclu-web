export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export const LIMITS = Object.freeze({ body: 24 * 1024 * 1024, cv: 2 * 1024 * 1024, audio: 3 * 1024 * 1024, questions: 20, text: 20000 });
export function must(ok: unknown, message: string, status = 400): asserts ok { if (!ok) throw new HttpError(status, message); }
export function email(value: unknown) {
  const s = String(value || '').trim().toLowerCase();
  must(s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s), 'Correo no válido.');
  return s;
}
export function phone(value: unknown) {
  const s = String(value || '').replace(/\D/g, '');
  must(s.length >= 8 && s.length <= 15, 'WhatsApp no válido.'); return s;
}
export function shortText(value: unknown, max: number, name: string) {
  must(typeof value === 'string' && value.trim().length > 0 && value.length <= max, `${name}: tamaño o formato no válido.`);
  return value.trim();
}
export function questions(value: unknown) {
  const list = String(value || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  must(list.length > 0 && list.length <= LIMITS.questions && list.every(x => x.length <= 1000), 'Preguntas no válidas.'); return list;
}
export function audioIndex(key: string, count: number) {
  must(/^audio_(?:[0-9]|1[0-9])$/.test(key), 'Grabación no válida.');
  const n = Number(key.slice(6)); must(n < count, 'Grabación fuera de rango.'); return n;
}
export async function boundedRequest(req: Request, limit = LIMITS.body) {
  const stated = Number(req.headers.get('content-length'));
  must(!Number.isFinite(stated) || stated <= limit, 'El envío es demasiado grande.', 413);
  if (!req.body) return req;
  const reader = req.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  while (true) {
    const { value, done } = await reader.read(); if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel(); throw new HttpError(413, 'El envío es demasiado grande.'); }
    chunks.push(value);
  }
  return new Request(req.url, { method: req.method, headers: req.headers, body: new Blob(chunks as BlobPart[]) });
}
export async function digest(value: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), x => x.toString(16).padStart(2, '0')).join('');
}
export function allowedEmail(value: string, allowlist: string) {
  return allowlist.split(',').map(x => x.trim().toLowerCase()).filter(Boolean).includes(value.toLowerCase());
}
