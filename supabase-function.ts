import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { encodeBase64 } from 'jsr:@std/encoding/base64';
import * as OTPAuth from 'npm:otpauth@9.3.4';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY);
const PANEL_URL = 'https://bettercallcenters.github.io/reclu-web/';

let CFG: Record<string, string> | null = null;
let cfgAt = 0;
async function cfg() {
  if (!CFG || Date.now() - cfgAt > 30000) {
    const { data } = await admin.from('reclu_config').select('key,value');
    CFG = Object.fromEntries((data || []).map((r: any) => [r.key, r.value]));
    cfgAt = Date.now();
  }
  return CFG;
}
const EVAL_MODEL_DEFAULT = 'claude-opus-4-8';
const esc = (s: string) => String(s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!));

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, x-reclu-token', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...CORS } });

async function validCode(c: Record<string, string>, code: string) {
  if (!code) return false;
  if (c.recruiter_password && code === c.recruiter_password) return true;
  const secret = c.totp_secret;
  if (secret) {
    try { const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 }); return totp.validate({ token: code, window: 1 }) !== null; } catch { return false; }
  }
  return false;
}

async function sesionValida(token: string) {
  if (!token) return false;
  const { data } = await admin.from('reclu_sesiones').select('expira').eq('token', token).single();
  return !!(data && new Date(data.expira) > new Date());
}

const s5 = { type: 'integer', enum: [1, 2, 3, 4, 5] };
const crit = () => ({ type: 'object', additionalProperties: false, properties: { puntuacion: s5, comentario: { type: 'string' } }, required: ['puntuacion', 'comentario'] });
const SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    idioma_detectado: { type: 'string' },
    puntuacion_general: { type: 'integer', enum: [1,2,3,4,5,6,7,8,9,10] },
    recomendacion: { type: 'string', enum: ['Avanzar','Dudoso','No avanzar'] },
    resumen: { type: 'string' },
    criterios: { type: 'object', additionalProperties: false, properties: { experiencia: crit(), carisma: crit(), comunicacion: crit() }, required: ['experiencia','carisma','comunicacion'] },
    preguntas: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { pregunta: { type: 'string' }, respondio: { type: 'boolean' }, evaluacion: { type: 'string' }, puntuacion: s5 }, required: ['pregunta','respondio','evaluacion','puntuacion'] } },
    fortalezas: { type: 'array', items: { type: 'string' } },
    preocupaciones: { type: 'array', items: { type: 'string' } },
    banderas_rojas: { type: 'array', items: { type: 'string' } },
  },
  required: ['idioma_detectado','puntuacion_general','recomendacion','resumen','criterios','preguntas','fortalezas','preocupaciones','banderas_rojas'],
};

async function transcribe(bytes: Uint8Array, filename: string, mime: string) {
  const key = (await cfg()).openai_key;
  if (!key) throw new Error('Falta openai_key en reclu_config');
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type: mime || 'application/octet-stream' }), filename);
  fd.append('model', 'whisper-1');
  fd.append('response_format', 'json');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: fd });
  if (!r.ok) throw new Error('Whisper ' + r.status + ': ' + await r.text());
  return (await r.json()).text || '';
}

async function evaluate(respuestas: any[], puesto: any, cv: any) {
  const c = await cfg();
  const key = c.anthropic_key;
  if (!key) throw new Error('Falta anthropic_key en reclu_config');
  const model = c.eval_model || EVAL_MODEL_DEFAULT;
  const system = 'Eres un reclutador experto que evalua candidatos para un centro de llamadas bilingue. Recibes: (1) que buscamos, (2) el CURRICULUM del candidato, y (3) cada PREGUNTA con la transcripcion del audio en que la respondio. Los dos criterios de mayor peso son EXPERIENCIA (respaldala con el curriculum y el audio) y CARISMA (energia, calidez y actitud de servicio). Evalua de forma justa, concreta y honesta, SIEMPRE en espanol. Si una respuesta esta vacia, marca respondio=false. No inventes nada.';
  const bloque = respuestas.map((r, i) => `PREGUNTA ${i+1}: ${r.pregunta}\nRESPUESTA (audio transcrito): """${(r.transcripcion||'').trim() || '(sin respuesta)'}"""`).join('\n\n');
  let prompt = `QUE BUSCAMOS:\n${puesto?.instrucciones || ''}\n\n`;
  if (cv?.kind === 'texto' && cv.texto?.trim()) prompt += `CURRICULUM (pegado):\n"""\n${cv.texto}\n"""\n\n`;
  else if (cv?.kind === 'pdf') prompt += 'El curriculum va adjunto como PDF en este mensaje.\n\n';
  else prompt += '(Sin curriculum; evalua la experiencia solo con las respuestas.)\n\n';
  prompt += `RESPUESTAS DEL CANDIDATO:\n\n${bloque}\n\nDevuelve la ficha estructurada. En "preguntas" incluye una entrada por cada pregunta, en el mismo orden.`;
  const content = cv?.kind === 'pdf'
    ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: cv.base64 } }, { type: 'text', text: prompt }]
    : prompt;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 4000, thinking: { type: 'adaptive' }, output_config: { format: { type: 'json_schema', schema: SCHEMA } }, system, messages: [{ role: 'user', content }] }),
  });
  if (!r.ok) throw new Error('Claude ' + r.status + ': ' + await r.text());
  const data = await r.json();
  const tb = (data.content || []).find((b: any) => b.type === 'text');
  if (!tb) throw new Error('La evaluacion no devolvio texto');
  return JSON.parse(tb.text);
}

async function enviarCorreoConfirmacion(c: Record<string, string>, correo: string, candidato: string, puestoTitulo: string) {
  const rk = c.resend_key, from = c.email_from;
  if (!rk || !from || !correo) return;
  const empresa = c.email_empresa || 'Reclutamiento';
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222;line-height:1.5"><p>Hola ${esc(candidato)},</p><p>Recibimos tu aplicacion para <b>${esc(puestoTitulo)}</b>. Gracias por tomarte el tiempo de grabar tus respuestas.</p><p>Vamos a revisar tu aplicacion y, si avanzas al siguiente paso, te contactaremos por WhatsApp.</p><p>Saludos,<br>${esc(empresa)}</p></div>`;
  await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${rk}`, 'content-type': 'application/json' }, body: JSON.stringify({ from, to: correo, subject: 'Recibimos tu aplicacion', html }) });
}

async function enviarAlertaBot(c: Record<string, string>, text: string) {
  const base = c.bot_url, jid = c.alert_jid, key = c.bot_secret;
  if (!base || !jid || !key) return false;
  try {
    const r = await fetch(`${base.replace(/\/$/, '')}/wa/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jid, key, text }),
    });
    const d = await r.json().catch(() => ({}));
    return !!(d && (d as any).ok);
  } catch { return false; }
}

async function notificarWhatsApp(c: Record<string, string>, nombre: string, ciudad: string, puestoTitulo: string, evaluacion: any, candidatoId: string, puestoId: string) {
  const e = evaluacion || {};
  const link = `${PANEL_URL}?candidato=${candidatoId}&puesto=${puestoId}`;
  const reco = e.recomendacion || '';
  const emo = reco === 'Avanzar' ? '\uD83D\uDFE2' : reco === 'Dudoso' ? '\uD83D\uDFE1' : reco === 'No avanzar' ? '\uD83D\uDD34' : '\u26AA';
  const resumen = String(e.resumen || '').trim();
  const resumenCorto = resumen.length > 240 ? resumen.slice(0, 237) + '\u2026' : resumen;
  const texto = `\u2705 *NUEVO CANDIDATO*\n\n\uD83D\uDC64 *${nombre}*\n\uD83D\uDCCD ${ciudad}\n\uD83D\uDCCB ${puestoTitulo}\n${emo} ${e.puntuacion_general || '?'}/10 \u2014 ${reco}` + (resumenCorto ? `\n\n\uD83D\uDCDD ${resumenCorto}` : '') + `\n\n\uD83D\uDC49 Ver ficha:\n${link}`;
  const okBot = await enviarAlertaBot(c, texto);
  if (!okBot && c.callmebot_phone && c.callmebot_key) {
    const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(c.callmebot_phone)}&text=${encodeURIComponent(texto)}&apikey=${encodeURIComponent(c.callmebot_key)}`;
    await fetch(url);
  }
}

async function vista(req: Request) {
  const c = await cfg();
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const puesto_id = String(body.puesto_id || '').trim();
  if (!puesto_id) return j({ ok: false });
  const ua = String(req.headers.get('user-agent') || '').slice(0, 300);
  await admin.from('reclu_vistas').insert({ puesto_id, user_agent: ua });
  const { count } = await admin.from('reclu_vistas').select('id', { count: 'exact', head: true }).eq('puesto_id', puesto_id);
  const { data: p } = await admin.from('reclu_puestos').select('titulo').eq('id', puesto_id).single();
  const titulo = p?.titulo || 'puesto';
  const texto = `\uD83D\uDC40 *Abrieron el link*\n\uD83D\uDCCB ${titulo}\n\uD83D\uDE4B Van *${count || 1}* aperturas en total\n\n_Es solo que lo abrieron; todavia no aplican._`;
  try { await enviarAlertaBot(c, texto); } catch (_) { /* la alerta no debe frenar nada */ }
  return j({ ok: true });
}

function audioExt(mime: string) { return mime.includes('webm') ? 'webm' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : (mime.includes('mp4') || mime.includes('m4a')) ? 'm4a' : mime.includes('mpeg') ? 'mp3' : 'webm'; }

async function aplicar(req: Request) {
  const c = await cfg();
  const form = await req.formData();
  const candidato = String(form.get('candidato') || '').trim();
  const whatsapp = String(form.get('whatsapp') || '').trim();
  const correo = String(form.get('correo') || '').trim();
  const ubicacion = String(form.get('ubicacion') || '').trim();
  const puesto_id = String(form.get('puesto_id') || '').trim();
  const cvTexto = String(form.get('cvTexto') || '').trim();
  let preguntas: string[] = [];
  try { preguntas = JSON.parse(String(form.get('preguntas') || '[]')); } catch { preguntas = []; }
  if (!candidato) return j({ error: 'Falta el nombre.' }, 400);
  if (!whatsapp) return j({ error: 'Falta el WhatsApp.' }, 400);
  if (!correo) return j({ error: 'Falta el correo.' }, 400);
  if (!ubicacion) return j({ error: 'Falta la ciudad.' }, 400);
  if (!puesto_id) return j({ error: 'Falta el puesto.' }, 400);
  const cvFile = form.get('cv');
  if (!(cvFile instanceof File) && !cvTexto) return j({ error: 'Falta el curriculum.' }, 400);
  const audios: { idx: number; file: File }[] = [];
  for (const [k, v] of form.entries()) if (k.startsWith('audio_') && v instanceof File) audios.push({ idx: Number(k.slice(6)), file: v });
  audios.sort((a, b) => a.idx - b.idx);
  if (!audios.length) return j({ error: 'Faltan las grabaciones.' }, 400);
  const whatsapp_norm = whatsapp.replace(/[^0-9]/g, '');
  const dupMsg = 'Este numero de WhatsApp o correo ya envio una aplicacion para este puesto. Si ya mandaste tus audios antes, no necesitas volver a enviarlos. Gracias!';
  const { data: dupC } = await admin.from('reclu_candidatos').select('id').eq('puesto_id', puesto_id).ilike('correo', correo).limit(1);
  if (dupC && dupC.length) return j({ error: dupMsg }, 409);
  if (whatsapp_norm) { const { data: dupT } = await admin.from('reclu_candidatos').select('id').eq('puesto_id', puesto_id).eq('whatsapp_norm', whatsapp_norm).limit(1); if (dupT && dupT.length) return j({ error: dupMsg }, 409); }
  const { data: puesto } = await admin.from('reclu_puestos').select('*').eq('id', puesto_id).single();
  if (!puesto) return j({ error: 'Puesto no encontrado.' }, 400);
  const id = crypto.randomUUID();
  let cv_path: string | null = null, cv_nombre: string | null = null, cv_mime: string | null = null, cv_texto: string | null = null, cvEval: any = null;
  if (cvFile instanceof File) {
    const bytes = new Uint8Array(await cvFile.arrayBuffer());
    const ext = cvFile.type === 'application/pdf' ? 'pdf' : (cvFile.name.split('.').pop() || 'txt');
    cv_path = `${id}.${ext}`; cv_nombre = cvFile.name; cv_mime = cvFile.type;
    await admin.storage.from('reclu-cvs').upload(cv_path, new Blob([bytes], { type: cvFile.type }), { contentType: cvFile.type, upsert: true });
    cvEval = cvFile.type === 'application/pdf' ? { kind: 'pdf', base64: encodeBase64(bytes) } : { kind: 'texto', texto: new TextDecoder().decode(bytes) };
  } else { cv_texto = cvTexto; cvEval = { kind: 'texto', texto: cvTexto }; }
  const respuestas: any[] = [];
  for (const { idx, file } of audios) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const path = `${id}/${idx}.${audioExt(file.type)}`;
    await admin.storage.from('reclu-audios').upload(path, new Blob([bytes], { type: file.type }), { contentType: file.type, upsert: true });
    const tx = await transcribe(bytes, `p${idx}.${audioExt(file.type)}`, file.type);
    respuestas[idx] = { pregunta: preguntas[idx] || `Pregunta ${idx+1}`, transcripcion: tx, audio_path: path };
  }
  preguntas.forEach((p, i) => { if (!respuestas[i]) respuestas[i] = { pregunta: p, transcripcion: '', audio_path: null }; });
  const evaluacion = await evaluate(respuestas, puesto, cvEval);
  const transcripcion = respuestas.map((r, i) => `[P${i+1}] ${r.pregunta}\n${r.transcripcion}`).join('\n\n');
  await admin.from('reclu_candidatos').insert({ id, puesto_id, puesto_titulo: puesto.titulo, nombre: candidato, whatsapp, whatsapp_norm, correo, ubicacion, cv_path, cv_nombre, cv_mime, cv_texto, respuestas, transcripcion, evaluacion });
  try { await enviarCorreoConfirmacion(c, correo, candidato, puesto.titulo); } catch (_) { /* el email no debe frenar el envio */ }
  try { await notificarWhatsApp(c, candidato, ubicacion, puesto.titulo, evaluacion, id, puesto_id); } catch (_) { /* la notif no debe frenar el envio */ }
  return j({ ok: true });
}

async function listCandidatos(url: URL) {
  const puesto_id = url.searchParams.get('puesto_id');
  let q = admin.from('reclu_candidatos').select('*').order('created_at', { ascending: false });
  if (puesto_id) q = q.eq('puesto_id', puesto_id);
  const { data } = await q;
  const out: any[] = [];
  for (const c of data || []) {
    const respuestas: any[] = [];
    for (const r of c.respuestas || []) {
      let audioUrl: string | null = null;
      if (r.audio_path) { const { data: s } = await admin.storage.from('reclu-audios').createSignedUrl(r.audio_path, 7200); audioUrl = s?.signedUrl || null; }
      respuestas.push({ ...r, audioUrl });
    }
    let cvUrl: string | null = null;
    if (c.cv_path) { const { data: s } = await admin.storage.from('reclu-cvs').createSignedUrl(c.cv_path, 7200); cvUrl = s?.signedUrl || null; }
    out.push({ ...c, respuestas, cvUrl });
  }
  return j(out);
}

async function reevaluar(url: URL) {
  const id = url.searchParams.get('id');
  const { data: c } = await admin.from('reclu_candidatos').select('*').eq('id', id).single();
  if (!c) return j({ error: 'No encontrado' }, 404);
  const { data: puesto } = await admin.from('reclu_puestos').select('*').eq('id', c.puesto_id).single();
  let cvEval: any = null;
  if (c.cv_path) { const { data: blob } = await admin.storage.from('reclu-cvs').download(c.cv_path); if (blob) { const bytes = new Uint8Array(await blob.arrayBuffer()); cvEval = c.cv_mime === 'application/pdf' ? { kind: 'pdf', base64: encodeBase64(bytes) } : { kind: 'texto', texto: new TextDecoder().decode(bytes) }; } }
  else if (c.cv_texto) cvEval = { kind: 'texto', texto: c.cv_texto };
  const evaluacion = await evaluate(c.respuestas || [], puesto || { instrucciones: '' }, cvEval);
  await admin.from('reclu_candidatos').update({ evaluacion }).eq('id', id);
  return j({ ok: true });
}

async function borrar(url: URL) {
  const id = url.searchParams.get('id');
  const { data: c } = await admin.from('reclu_candidatos').select('*').eq('id', id).single();
  if (c) {
    const paths = (c.respuestas || []).map((r: any) => r.audio_path).filter(Boolean);
    if (paths.length) await admin.storage.from('reclu-audios').remove(paths);
    if (c.cv_path) await admin.storage.from('reclu-cvs').remove([c.cv_path]);
  }
  await admin.from('reclu_candidatos').delete().eq('id', id);
  return j({ ok: true });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const url = new URL(req.url);
  const action = url.searchParams.get('action') || 'config';
  const method = req.method;
  try {
    const c = await cfg();
    if (action === 'config') return j({ openai: !!c.openai_key, anthropic: !!c.anthropic_key, pass: !!(c.recruiter_password || c.totp_secret), email: !!(c.resend_key && c.email_from), whatsapp: !!(c.callmebot_phone && c.callmebot_key) });
    if (action === 'puesto' && method === 'GET') { const id = url.searchParams.get('id'); const { data } = await admin.from('reclu_puestos').select('id,titulo,descripcion,preguntas,activo').eq('id', id).single(); return j(data || {}); }
    if (action === 'aplicar' && method === 'POST') return await aplicar(req);
    if (action === 'visto' && method === 'POST') return await vista(req);
    if (action === 'login' && method === 'POST') { const b = await req.json().catch(() => ({})); const code = String((b as any).code || '').trim(); if (!(await validCode(c, code))) return j({ error: 'Codigo invalido' }, 401); const token = crypto.randomUUID(); const expira = new Date(Date.now() + 8 * 3600 * 1000).toISOString(); await admin.from('reclu_sesiones').insert({ token, expira }); await admin.from('reclu_sesiones').delete().lt('expira', new Date().toISOString()); return j({ token, expira }); }
    const _tok = req.headers.get('x-reclu-token') || '';
    if (!(_tok && c.panel_token && _tok === c.panel_token) && !(await sesionValida(_tok))) return j({ error: 'No autorizado' }, 401);
    if (action === 'puestos' && method === 'GET') { const { data } = await admin.from('reclu_puestos').select('*').order('created_at', { ascending: true }); return j(data || []); }
    if (action === 'guardar_puesto' && method === 'POST') { const b = await req.json(); if (b.id) { const { data } = await admin.from('reclu_puestos').update({ titulo: b.titulo, descripcion: b.descripcion ?? '', instrucciones: b.instrucciones, preguntas: b.preguntas, activo: b.activo ?? true }).eq('id', b.id).select().single(); return j(data); } const { data } = await admin.from('reclu_puestos').insert({ titulo: b.titulo, descripcion: b.descripcion ?? '', instrucciones: b.instrucciones, preguntas: b.preguntas }).select().single(); return j(data); }
    if (action === 'borrar_puesto' && method === 'POST') { await admin.from('reclu_puestos').delete().eq('id', url.searchParams.get('id')); return j({ ok: true }); }
    if (action === 'estado' && method === 'POST') { const b = await req.json().catch(() => ({})); const id = url.searchParams.get('id'); const est = String((b as any).estado || '').trim(); if (!['nuevo','visto','contactado'].includes(est)) return j({ error: 'estado invalido' }, 400); await admin.from('reclu_candidatos').update({ estado: est }).eq('id', id); return j({ ok: true }); }
    if (action === 'candidatos' && method === 'GET') return await listCandidatos(url);
    if (action === 'reevaluar' && method === 'POST') return await reevaluar(url);
    if (action === 'borrar' && method === 'POST') return await borrar(url);
    return j({ error: 'Accion no encontrada' }, 404);
  } catch (e) { return j({ error: String((e as Error)?.message || e) }, 500); }
});
