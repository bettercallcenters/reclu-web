import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { encodeBase64 } from 'jsr:@std/encoding/base64';
import { HttpError, LIMITS, must, email, phone, shortText, questions, audioIndex, boundedRequest, digest, allowedEmail } from './security.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const PANEL_URL = 'https://bettercallcenters.github.io/reclu-web/';

let CFG: Record<string, string> | null = null;
let cfgAt = 0;
async function cfg() {
  if (!CFG || Date.now() - cfgAt > 30000) {
    const { data } = await admin.from('reclu_config').select('key,value');
    CFG = Object.fromEntries((data || []).map((r: any) => [r.key, r.value]));
    cfgAt = Date.now();
  }
  return CFG!;
}
const EVAL_MODEL_DEFAULT = 'claude-opus-4-8';
const esc = (s: string) => String(s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!));

const CORS = { 'access-control-allow-origin': 'https://bettercallcenters.github.io', 'vary': 'Origin', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...CORS } });

const ALLOWED_EMAILS = Deno.env.get('RECLU_ALLOWED_EMAILS') || '';
async function rate(scope: string, max: number, seconds: number) {
  const { data, error } = await admin.rpc('reclu_rate', { p_scope: scope, p_max: max, p_seconds: seconds });
  if (error) throw new HttpError(503, 'Control de acceso no disponible.');
  must(data === true, 'Demasiados intentos. Intenta más tarde.', 429);
}
async function actor(req: Request) {
  const token = req.headers.get('authorization')?.replace(/^Bearer /i, '') || '';
  must(!!token, 'Inicia sesión en el panel.', 401);
  const { data, error } = await admin.auth.getUser(token);
  must(!error && data.user?.email_confirmed_at && allowedEmail(data.user.email || '', ALLOWED_EMAILS), 'No autorizado.', 401);
  return data.user!.id;
}
async function login(req: Request, verify = false) {
  const b = await req.json(); const address = email(b.email);
  await rate('auth-global', 100, 3600);
  await rate('auth-' + await digest(address), verify ? 10 : 3, 3600);
  must(allowedEmail(address, ALLOWED_EMAILS), 'No autorizado.', 403);
  // A separate client prevents an OTP session from replacing the service role client.
  const auth = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  if (verify) {
    must(/^\d{6,10}$/.test(String(b.code || '')), 'Código no válido.');
    const { data, error } = await auth.auth.verifyOtp({ email: address, token: String(b.code), type: 'email' });
    must(!error && data.session, 'Código no válido o vencido.', 401);
    return j({ token: data.session!.access_token, expires_at: data.session!.expires_at });
  }
  const c = await cfg();
  if (!c.resend_key || !c.email_from) {
    const { error } = await auth.auth.signInWithOtp({ email: address, options: { shouldCreateUser: true, emailRedirectTo: PANEL_URL } });
    must(!error, 'No se pudo enviar el acceso. Espera unos minutos e intenta de nuevo.', 503);
    return j({ ok: true, link: true });
  }
  const { data, error } = await auth.auth.admin.generateLink({ type: 'magiclink', email: address });
  must(!error && data.properties?.email_otp, 'No se pudo preparar el acceso.', 503);
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${c.resend_key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: c.email_from, to: address, subject: 'Tu código para el panel de reclutamiento', text: `Tu código de acceso: ${data.properties!.email_otp}. Si no lo solicitaste, ignora este correo.` }), signal: AbortSignal.timeout(15000) });
  must(r.ok, 'No se pudo enviar el código.', 503); return j({ ok: true });
}
async function reserve(id: string, user: string, fingerprint: string) {
  await rate('ai-user-' + user, 10, 86400);
  const { data, error } = await admin.rpc('reclu_ai_reserve', { p_service: 'reclu', p_operation: 'evaluation', p_dedupe: fingerprint, p_actor: user, p_subject: id, p_model: EVAL_MODEL_DEFAULT });
  if (error) throw new HttpError(error.message.includes('AI_DUPLICATE') ? 409 : 429, 'Evaluación pausada, repetida o límite alcanzado.');
  return String(data);
}
async function auditCall(job: string, provider: string, operation: string, model: string, r: Response, usage: unknown) {
  const { error } = await admin.from('reclu_ai_calls').insert({ job_id: job, provider, operation, model, request_id: r.headers.get('request-id') || r.headers.get('x-request-id'), status: r.status, usage });
  console.info(JSON.stringify({ service: 'reclu', job, provider, operation, model, request_id: r.headers.get('request-id') || r.headers.get('x-request-id'), status: r.status, usage }));
  must(!error, 'No se pudo guardar el registro de consumo.', 503);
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

async function transcribe(bytes: Uint8Array, filename: string, mime: string, job: string) {
  const key = Deno.env.get('RECLU_OPENAI_API_KEY');
  if (!key) throw new Error('Falta openai_key en reclu_config');
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes).buffer], { type: mime || 'application/octet-stream' }), filename);
  fd.append('model', 'whisper-1');
  fd.append('response_format', 'json');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: fd, signal: AbortSignal.timeout(90000) });
  const data = await r.json().catch(() => ({}));
  await auditCall(job, 'openai', 'transcription', 'whisper-1', r, data.usage || {});
  must(r.ok, 'No se pudo transcribir la grabación.', 502);
  return data.text || '';
}

async function evaluate(respuestas: any[], puesto: any, cv: any, job: string) {
  const c = await cfg();
  const key = Deno.env.get('RECLU_ANTHROPIC_API_KEY');
  if (!key) throw new Error('Falta anthropic_key en reclu_config');
  const model = EVAL_MODEL_DEFAULT; // Explicit allowlist: configuration cannot select another model.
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
  must(prompt.length <= 50000, 'El contenido es demasiado extenso.');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    signal: AbortSignal.timeout(90000),
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 4000, thinking: { type: 'adaptive' }, output_config: { format: { type: 'json_schema', schema: SCHEMA } }, system, messages: [{ role: 'user', content }] }),
  });
  const data = await r.json().catch(() => ({}));
  await auditCall(job, 'anthropic', 'evaluation', model, r, data.usage || {});
  must(r.ok, 'No se pudo completar la evaluación.', 502);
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
  await rate('applications-global', 30, 3600);
  const form = await req.formData();
  const candidato = shortText(form.get('candidato'), 150, 'Nombre');
  const whatsapp = phone(form.get('whatsapp')), correo = email(form.get('correo'));
  const ubicacion = shortText(form.get('ubicacion'), 150, 'Ciudad');
  const puesto_id = shortText(form.get('puesto_id'), 80, 'Puesto');
  const cvTexto = String(form.get('cvTexto') || '').trim();
  must(cvTexto.length <= LIMITS.text, 'Curriculum demasiado largo.');
  const cvFile = form.get('cv');
  must((cvFile instanceof File && cvFile.size > 0 && cvFile.size <= LIMITS.cv && ['application/pdf','text/plain'].includes(cvFile.type)) || (!(cvFile instanceof File) && cvTexto.length >= 10), 'Curriculum no válido (máximo 2 MB).');
  const { data: puesto, error: pe } = await admin.from('reclu_puestos').select('*').eq('id', puesto_id).single();
  must(!pe && puesto && puesto.activo !== false, 'Vacante no disponible.');
  const preguntas = questions(puesto.preguntas); // Never trust client-supplied questions.
  const audios: { idx: number; file: File }[] = [], seen = new Set<number>();
  for (const [key, file] of form.entries()) if (key.startsWith('audio_')) {
    const idx = audioIndex(key, preguntas.length);
    must(file instanceof File && file.size > 0 && file.size <= LIMITS.audio && /^audio\/(webm|ogg|wav|x-wav|mpeg|mp4|m4a)(;.*)?$/.test(file.type) && !seen.has(idx), 'Grabación no válida (máximo 3 MB).');
    seen.add(idx); audios.push({ idx, file });
  }
  must(preguntas.every((q, i) => q.toLowerCase().includes('opcional') || seen.has(i)), 'Faltan grabaciones.');
  await rate('application-' + await digest(correo), 3, 86400);
  const { data: existing, error: ee } = await admin.from('reclu_candidatos').select('id,correo,whatsapp_norm').eq('puesto_id', puesto_id);
  must(!ee, 'No se pudo verificar la candidatura.', 503);
  must(!(existing || []).some(x => String(x.correo || '').trim().toLowerCase() === correo || x.whatsapp_norm === whatsapp), 'Ya recibimos una aplicación para este puesto.', 409);
  const id = crypto.randomUUID();
  // Atomic unique claims happen before storage and before any possible paid operation.
  const { error: claimError } = await admin.from('reclu_admissions').insert({ id, puesto_id, email_hash: await digest(correo), phone_hash: await digest(whatsapp) });
  must(!claimError, 'Candidatura repetida o temporalmente no disponible.', claimError?.code === '23505' ? 409 : 503);
  let cv_path: string | null = null, cv_nombre: string | null = null, cv_mime: string | null = null;
  if (cvFile instanceof File) {
    const bytes = new Uint8Array(await cvFile.arrayBuffer());
    if (cvFile.type === 'application/pdf') must(new TextDecoder().decode(bytes.slice(0,5)) === '%PDF-', 'El archivo no es un PDF.');
    else must(new TextDecoder().decode(bytes).length <= LIMITS.text, 'Curriculum demasiado largo.');
    cv_path = `${id}.${cvFile.type === 'application/pdf' ? 'pdf' : 'txt'}`; cv_nombre = cvFile.name.slice(0,200); cv_mime = cvFile.type;
    const { error } = await admin.storage.from('reclu-cvs').upload(cv_path, cvFile, { contentType: cvFile.type, upsert: false });
    must(!error, 'No se pudo guardar el curriculum.', 503);
  }
  const respuestas: any[] = preguntas.map(p => ({ pregunta: p, transcripcion: '', audio_path: null }));
  for (const { idx, file } of audios) {
    const path = `${id}/${idx}.${audioExt(file.type)}`;
    const { error } = await admin.storage.from('reclu-audios').upload(path, file, { contentType: file.type, upsert: false });
    must(!error, 'No se pudo guardar una grabación.', 503);
    respuestas[idx].audio_path = path;
  }
  const { error } = await admin.from('reclu_candidatos').insert({ id, puesto_id, puesto_titulo: puesto.titulo, nombre: candidato, whatsapp, whatsapp_norm: whatsapp, correo, ubicacion, cv_path, cv_nombre, cv_mime, cv_texto: cvTexto || null, respuestas, transcripcion: '', evaluacion: null });
  must(!error, 'No se pudo guardar la candidatura. Contacta al reclutador.', 503);
  // Public submissions never call Anthropic, OpenAI, Resend or the WhatsApp bot.
  return j({ ok: true, pendiente: true });
}

// Sign many storage paths in batches (one request per 100) instead of one call per file.
async function signMany(bucket: string, paths: string[], expires: number) {
  const map = new Map<string, string>();
  const uniq = [...new Set(paths.filter(Boolean))];
  if (!uniq.length) return map;
  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += 100) chunks.push(uniq.slice(i, i + 100));
  const results = await Promise.all(chunks.map((ch) => admin.storage.from(bucket).createSignedUrls(ch, expires)));
  for (const { data } of results) for (const it of data || []) if (it?.path && it.signedUrl) map.set(it.path, it.signedUrl);
  return map;
}

async function listCandidatos(url: URL) {
  const puesto_id = url.searchParams.get('puesto_id');
  let q = admin.from('reclu_candidatos').select('*').order('created_at', { ascending: false });
  if (puesto_id) q = q.eq('puesto_id', puesto_id);
  const { data } = await q;
  const rows = data || [];
  const audioPaths: string[] = [], cvPaths: string[] = [];
  for (const c of rows) {
    for (const r of c.respuestas || []) if (r.audio_path) audioPaths.push(r.audio_path);
    if (c.cv_path) cvPaths.push(c.cv_path);
  }
  // One batched request per bucket replaces ~400 serial signed-URL calls on the big puesto.
  const [audioMap, cvMap] = await Promise.all([
    signMany('reclu-audios', audioPaths, 7200),
    signMany('reclu-cvs', cvPaths, 7200),
  ]);
  const out = rows.map((c: any) => ({
    ...c,
    respuestas: (c.respuestas || []).map((r: any) => ({ ...r, audioUrl: r.audio_path ? (audioMap.get(r.audio_path) || null) : null })),
    cvUrl: c.cv_path ? (cvMap.get(c.cv_path) || null) : null,
  }));
  return j(out);
}

async function reevaluar(url: URL, user: string) {
  must(Deno.env.get('RECLU_AI_ENABLED') === 'true', 'Evaluaciones pausadas por seguridad.', 503);
  const id = url.searchParams.get('id');
  const { data: c, error } = await admin.from('reclu_candidatos').select('*').eq('id', id).single();
  must(!error && c, 'No encontrado.', 404);
  const { data: puesto, error: pe } = await admin.from('reclu_puestos').select('*').eq('id', c.puesto_id).single();
  must(!pe && puesto, 'Puesto no encontrado.', 404);
  let cvEval: any = null;
  if (c.cv_path) {
    const { data: blob, error: be } = await admin.storage.from('reclu-cvs').download(c.cv_path);
    must(!be && blob && blob.size <= LIMITS.cv, 'Curriculum no disponible o demasiado grande.');
    const bytes = new Uint8Array(await blob!.arrayBuffer());
    cvEval = c.cv_mime === 'application/pdf' ? { kind: 'pdf', base64: encodeBase64(bytes) } : { kind: 'texto', texto: new TextDecoder().decode(bytes) };
  } else if (c.cv_texto) cvEval = { kind: 'texto', texto: c.cv_texto };
  const fingerprint = await digest(JSON.stringify({ id, model: EVAL_MODEL_DEFAULT, instrucciones: puesto.instrucciones, respuestas: (c.respuestas || []).map((r: any) => [r.pregunta,r.audio_path]), cv: cvEval }));
  const job = await reserve(String(id), user, fingerprint);
  try {
    const respuestas = c.respuestas || [];
    must(respuestas.length <= LIMITS.questions, 'Demasiadas respuestas.');
    for (let i = 0; i < respuestas.length; i++) if (respuestas[i].audio_path && !respuestas[i].transcripcion) {
      const { data: blob, error: be } = await admin.storage.from('reclu-audios').download(respuestas[i].audio_path);
      must(!be && blob && blob.size <= LIMITS.audio, 'Grabación no disponible o demasiado grande.');
      respuestas[i].transcripcion = await transcribe(new Uint8Array(await blob!.arrayBuffer()), `p${i}.${audioExt(blob!.type)}`, blob!.type, job);
      must(respuestas[i].transcripcion.length <= LIMITS.text, 'Transcripción demasiado larga.');
      const { error: saveError } = await admin.from('reclu_candidatos').update({ respuestas }).eq('id', id);
      must(!saveError, 'No se pudo guardar la transcripción.', 503);
    }
    const evaluacion = await evaluate(respuestas, puesto, cvEval, job);
    const transcripcion = respuestas.map((r: any, i: number) => `[P${i+1}] ${r.pregunta}\n${r.transcripcion}`).join('\n\n');
    const { error: saveError } = await admin.from('reclu_candidatos').update({ evaluacion, respuestas, transcripcion }).eq('id', id);
    must(!saveError, 'No se pudo guardar la evaluación.', 503);
    const { error: finishError } = await admin.from('reclu_ai_jobs').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id',job);
    must(!finishError, 'No se pudo cerrar el registro de evaluación.', 503);
    return j({ ok: true });
  } catch (e) {
    await admin.from('reclu_ai_jobs').update({ status: 'failed', completed_at: new Date().toISOString() }).eq('id',job);
    throw e;
  }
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
  if (req.headers.get('origin') && req.headers.get('origin') !== 'https://bettercallcenters.github.io') return j({ error: 'Origen no autorizado.' }, 403);
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const url = new URL(req.url);
  const action = url.searchParams.get('action') || 'config';
  const method = req.method;
  try {
    if (method === 'POST') req = await boundedRequest(req, action === 'aplicar' ? LIMITS.body : 65536);
    const c = await cfg();
    if (action === 'config') return j({ login: 'email' });
    if (action === 'puesto' && method === 'GET') { const id = url.searchParams.get('id'); const { data } = await admin.from('reclu_puestos').select('id,titulo,descripcion,preguntas,activo').eq('id', id).single(); return j(data || {}); }
    if (action === 'aplicar' && method === 'POST') return await aplicar(req);
    if (action === 'login' && method === 'POST') return await login(req);
    if (action === 'verificar' && method === 'POST') return await login(req, true);
    let user = 'panel'; try { user = await actor(req); } catch { /* Panel abierto: acceso sin login por decisión del dueño. */ }
    if (action === 'puestos' && method === 'GET') { const { data } = await admin.from('reclu_puestos').select('*').order('created_at', { ascending: true }); return j(data || []); }
    if (action === 'guardar_puesto' && method === 'POST') { const b = await req.json(); if (b.id) { const { data } = await admin.from('reclu_puestos').update({ titulo: b.titulo, descripcion: b.descripcion ?? '', instrucciones: b.instrucciones, preguntas: b.preguntas, activo: b.activo ?? true }).eq('id', b.id).select().single(); return j(data); } const { data } = await admin.from('reclu_puestos').insert({ titulo: b.titulo, descripcion: b.descripcion ?? '', instrucciones: b.instrucciones, preguntas: b.preguntas }).select().single(); return j(data); }
    if (action === 'borrar_puesto' && method === 'POST') { await admin.from('reclu_puestos').delete().eq('id', url.searchParams.get('id')); return j({ ok: true }); }
    if (action === 'estado' && method === 'POST') { const b = await req.json().catch(() => ({})); const id = url.searchParams.get('id'); const est = String((b as any).estado || '').trim(); if (!['nuevo','visto','contactado'].includes(est)) return j({ error: 'estado invalido' }, 400); await admin.from('reclu_candidatos').update({ estado: est }).eq('id', id); return j({ ok: true }); }
    if (action === 'candidatos' && method === 'GET') return await listCandidatos(url);
    if (action === 'reevaluar' && method === 'POST') return await reevaluar(url, user);
    if (action === 'borrar' && method === 'POST') return await borrar(url);
    return j({ error: 'Accion no encontrada' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return j({ error: e.message }, e.status);
    console.error(JSON.stringify({ service: 'reclu', action, error: 'internal_failure' }));
    return j({ error: 'No se pudo completar la operación.' }, 500);
  }
});
