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
const GEMINI_MODEL = Deno.env.get('RECLU_GEMINI_MODEL') || 'gemini-2.5-flash';
const esc = (s: string) => String(s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!));

const CORS = { 'access-control-allow-origin': 'https://bettercallcenters.github.io', 'vary': 'Origin', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...CORS } });
// Origenes permitidos: el panel/form en GitHub Pages y el espejo en Cloudflare Pages.
const ALLOWED_ORIGINS = new Set(['https://bettercallcenters.github.io', 'https://reclu-web.pages.dev']);
function withCors(res: Response, origin: string | null) {
  res.headers.set('access-control-allow-origin', origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://bettercallcenters.github.io');
  res.headers.set('vary', 'Origin');
  return res;
}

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
async function startJob(subject: string, actor: string) {
  const { data, error } = await admin.from('reclu_ai_jobs').insert({ service: 'reclu', operation: 'evaluation', dedupe: crypto.randomUUID(), actor, subject, model: GEMINI_MODEL, status: 'reserved' }).select('id').single();
  if (error) throw new HttpError(503, 'No se pudo iniciar la evaluación.');
  return String(data!.id);
}
async function auditCall(job: string, provider: string, operation: string, model: string, r: Response, usage: unknown) {
  const { error } = await admin.from('reclu_ai_calls').insert({ job_id: job, provider, operation, model, request_id: r.headers.get('request-id') || r.headers.get('x-request-id'), status: r.status, usage });
  console.info(JSON.stringify({ service: 'reclu', job, provider, operation, model, request_id: r.headers.get('request-id') || r.headers.get('x-request-id'), status: r.status, usage }));
  must(!error, 'No se pudo guardar el registro de consumo.', 503);
}

const gc = { type: 'OBJECT', properties: { puntuacion: { type: 'INTEGER' }, comentario: { type: 'STRING' } }, required: ['puntuacion', 'comentario'] };
const GEMINI_SCHEMA = {
  type: 'OBJECT',
  properties: {
    idioma_detectado: { type: 'STRING' },
    puntuacion_general: { type: 'INTEGER' },
    recomendacion: { type: 'STRING', enum: ['Avanzar', 'Dudoso', 'No avanzar'] },
    resumen: { type: 'STRING' },
    criterios: { type: 'OBJECT', properties: { experiencia: gc, carisma: gc, comunicacion: gc }, required: ['experiencia', 'carisma', 'comunicacion'] },
    preguntas: { type: 'ARRAY', items: { type: 'OBJECT', properties: { pregunta: { type: 'STRING' }, respondio: { type: 'BOOLEAN' }, evaluacion: { type: 'STRING' }, puntuacion: { type: 'INTEGER' } }, required: ['pregunta', 'respondio', 'evaluacion', 'puntuacion'] } },
    fortalezas: { type: 'ARRAY', items: { type: 'STRING' } },
    preocupaciones: { type: 'ARRAY', items: { type: 'STRING' } },
    banderas_rojas: { type: 'ARRAY', items: { type: 'STRING' } },
    ingles: { type: 'OBJECT', properties: { nivel: { type: 'STRING', enum: ['Nativo/Fluido', 'Avanzado', 'Intermedio', 'Basico', 'No evaluable'] }, acento: { type: 'STRING', enum: ['Americano', 'Britanico', 'Neutro', 'Marcado local/africano', 'No evaluable'] }, comentario: { type: 'STRING' } }, required: ['nivel', 'acento', 'comentario'] },
  },
  required: ['idioma_detectado', 'puntuacion_general', 'recomendacion', 'resumen', 'criterios', 'preguntas', 'fortalezas', 'preocupaciones', 'banderas_rojas'],
};

async function geminiCall(parts: any[], schema: any | null, operation: string, job: string) {
  const key = Deno.env.get('RECLU_GEMINI_API_KEY');
  if (!key) throw new Error('Falta RECLU_GEMINI_API_KEY');
  const generationConfig: any = { maxOutputTokens: operation === 'evaluation' ? 12000 : 8192, temperature: 0.2, thinkingConfig: { thinkingBudget: operation === 'evaluation' ? 4096 : 0 } };
  if (operation === 'voice') Object.assign(generationConfig, { temperature: 0, thinkingConfig: { thinkingBudget: 2048 } });
  if (schema) { generationConfig.responseMimeType = 'application/json'; generationConfig.responseSchema = schema; }
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    signal: AbortSignal.timeout(90000),
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
  });
  const data = await r.json().catch(() => ({}));
  await auditCall(job, 'google', operation, GEMINI_MODEL, r, data.usageMetadata || {});
  must(r.ok, 'No se pudo completar la operación de IA.', 502);
  if (data.promptFeedback?.blockReason) throw new HttpError(502, 'La IA bloqueó el contenido.');
  const cand = (data.candidates || [])[0];
  const text = (cand?.content?.parts || []).map((p: any) => p.text || '').join('');
  return text;
}

async function transcribe(bytes: Uint8Array, mime: string, job: string) {
  const parts = [
    { inlineData: { mimeType: (mime && mime.startsWith('audio/')) ? mime : 'audio/webm', data: encodeBase64(bytes) } },
    { text: 'Transcribe este audio palabra por palabra, en el mismo idioma en que habla la persona. Devuelve SOLO la transcripción, sin comentarios ni encabezados. Si no hay voz, devuelve una cadena vacía.' },
  ];
  const text = await geminiCall(parts, null, 'transcription', job);
  return (text || '').trim();
}

async function evaluate(respuestas: any[], puesto: any, cv: any, job: string, audios: { mime: string; b64: string }[] = []) {
  const sistema = 'Eres un reclutador experto para un centro de llamadas bilingue (ventas y atencion por telefono y WhatsApp). Evalua a cada candidato con: (1) QUE BUSCAMOS para el puesto, (2) su CURRICULUM, y (3) la transcripcion de los audios donde responde cada pregunta. Califica honesto, en espanol, sin inventar nada. Pondera sobre todo EXPERIENCIA real y comprobable: que respalde y RAZONE sus conclusiones con ejemplos concretos, no solo afirmaciones; y CARISMA: energia, calidez, actitud de servicio y como conecta con la gente. En COMUNICACION evalua COMO HABLA: claridad, fluidez, como ordena y conecta sus ideas, y si argumenta en vez de solo contestar. Toma en cuenta si tiene condiciones para trabajo remoto (internet estable, equipo, lugar sin ruido); si hay senales de mal internet o mal equipo, anotalo en preocupaciones o banderas_rojas. Si una respuesta esta vacia marca respondio=false. "puntuacion_general" va de 1 a 10; cada "puntuacion" de criterio y de pregunta va de 1 a 5.';
  const bloque = respuestas.map((r, i) => `PREGUNTA ${i+1}: ${r.pregunta}\nRESPUESTA (audio transcrito): """${(r.transcripcion||'').trim() || '(sin respuesta)'}"""`).join('\n\n');
  let prompt = `${sistema}\n\nQUE BUSCAMOS:\n${puesto?.instrucciones || ''}\n\n`;
  if (cv?.kind === 'texto' && cv.texto?.trim()) prompt += `CURRICULUM (pegado):\n"""\n${cv.texto}\n"""\n\n`;
  else if (cv?.kind === 'pdf') prompt += 'El curriculum va adjunto como PDF en este mensaje.\n\n';
  else prompt += '(Sin curriculum; evalua la experiencia solo con las respuestas.)\n\n';
  prompt += `RESPUESTAS DEL CANDIDATO:\n\n${bloque}\n\nDevuelve la ficha estructurada en JSON. En "preguntas" incluye una entrada por cada pregunta, en el mismo orden.`;
  if (audios.length) prompt += '\n\nADEMAS adjunto los AUDIOS REALES del candidato. Para este puesto el INGLES hablado es REQUISITO ELIMINATORIO: va a atender clientes por telefono.\nREGLA CLAVE: juzga el ingles SOLO escuchando los AUDIOS, NO por la transcripcion. La transcripcion esta autocorregida y suena mucho mas fluida y correcta de lo que la persona realmente habla; para juzgar el ingles, ignorala por completo y guiate solo por como SUENA en el audio.\nSE ESTRICTO Y HONESTO: "se entiende bien por telefono" significa que un cliente en EE.UU., en una llamada normal con algo de ruido, lo entenderia A LA PRIMERA sin pedir que repita. Si cuesta entender alguna frase, hay palabras mal pronunciadas, gramatica rota AL HABLAR, o tendrias que escuchar dos veces, eso es "regular" o "mal", NO "bien".\nNo castigues por el acento local en si; lo que importa es si se le ENTIENDE. Pero NO confundas "tiene experiencia y buen CV" con "habla buen ingles": son cosas distintas y un perfil excelente con mal ingles sigue siendo mal ingles.\nMUY IMPORTANTE: la IA tiende a SOBRECALIFICAR el ingles con acento porque ella misma lo entiende facil; un cliente real lo entiende MUCHO menos. Se CONSERVADOR: ante la duda, marca "regular". El estandar es un cliente comun de EE.UU., no una IA entrenada en mil acentos.\nANTES de calificar el ingles, en el campo "ingles"->"comentario" CITA entre comillas 1 o 2 frases textuales del audio que a un cliente le costaria entender; escribe "ninguna" SOLO si de verdad todo se entiende perfecto a la primera. Si logras citar aunque sea una frase dificil, entonces NO es "se entiende bien".\nLlena "ingles" con el nivel (Nativo/Fluido, Avanzado, Intermedio, Basico) y el acento (Americano, Britanico, Neutro o Marcado local/africano), juzgados por el audio.\nEMPIEZA el "resumen" con: "INGLES: <nivel>, se entiende <bien/regular/mal> por telefono." y di la verdad aunque el resto del perfil sea excelente.\nTOPE OBLIGATORIO: si el ingles hablado NO se entiende bien por telefono, la "puntuacion_general" NO puede pasar de 5 y la "recomendacion" NO puede ser "Avanzar", por mas experiencia o buen CV que tenga; anota el problema del ingles en "preocupaciones". En el criterio COMUNICACION califica como SUENA en el audio, no como se lee la transcripcion.';
  must(prompt.length <= 50000, 'El contenido es demasiado extenso.');
  const parts: any[] = [];
  if (cv?.kind === 'pdf') parts.push({ inlineData: { mimeType: 'application/pdf', data: cv.base64 } });
  for (const a of audios) parts.push({ inlineData: { mimeType: a.mime, data: a.b64 } });
  parts.push({ text: prompt });
  const text = await geminiCall(parts, GEMINI_SCHEMA, 'evaluation', job);
  if (!text) throw new Error('La evaluacion no devolvio texto');
  return JSON.parse(text);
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
  // Registra la apertura en silencio. El aviso a Hector va por un resumen
  // horario (pg_cron -> reclu_resumen_aperturas_nigeria), no por cada apertura.
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const puesto_id = String(body.puesto_id || '').trim();
  if (!puesto_id) return j({ ok: false });
  const ua = String(req.headers.get('user-agent') || '').slice(0, 300);
  await admin.from('reclu_vistas').insert({ puesto_id, user_agent: ua });
  return j({ ok: true });
}

function audioExt(mime: string) { return mime.includes('webm') ? 'webm' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : (mime.includes('mp4') || mime.includes('m4a')) ? 'm4a' : mime.includes('mpeg') ? 'mp3' : 'webm'; }

async function aplicar(req: Request) {
  await rate('applications-global', 300, 3600);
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
  // La solicitud pública responde de inmediato; la evaluación corre en segundo plano y nunca bloquea el envío.
  if (Deno.env.get('RECLU_AI_ENABLED') === 'true') {
    try { (globalThis as any).EdgeRuntime?.waitUntil(evaluarCandidato(id, 'auto', {}).catch((e: any) => console.error(JSON.stringify({ service: 'reclu', autoeval: id, error: e?.message })))); } catch { /* el envío nunca falla por la IA */ }
  }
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

// Lista ligera para el panel: solo lo que se ve en la tarjeta. El resto se pide con action=candidato.
async function listLite(puesto_id: string | null) {
  let q = admin.from('reclu_candidatos').select('id,puesto_id,puesto_titulo,nombre,whatsapp,ubicacion,correo,created_at,estado,decision,voz,cv_path,rec:evaluacion->>recomendacion,pts:evaluacion->puntuacion_general,a0:respuestas->0->>audio_path').order('created_at', { ascending: false });
  if (puesto_id) q = q.eq('puesto_id', puesto_id);
  const { data, error } = await q;
  if (error) throw error;
  const rows = (data || []) as any[];
  const [audioMap, cvMap] = await Promise.all([
    signMany('reclu-audios', rows.map((c) => c.a0), 7200),
    signMany('reclu-cvs', rows.map((c) => c.cv_path), 7200),
  ]);
  return j(rows.map(({ rec, pts, a0, cv_path, ...c }) => ({
    ...c,
    evaluacion: rec || pts != null ? { recomendacion: rec, puntuacion_general: pts } : null,
    audio0Url: audioMap.get(a0) || null,
    cvUrl: cvMap.get(cv_path) || null,
  })));
}

async function unCandidato(url: URL) {
  const { data: c, error } = await admin.from('reclu_candidatos').select('id,respuestas,evaluacion,voz').eq('id', url.searchParams.get('id')).single();
  if (error || !c) return j({ error: 'No se encontró el candidato.' }, 404);
  const m = await signMany('reclu-audios', (c.respuestas || []).map((r: any) => r.audio_path), 7200);
  return j({ ...c, respuestas: (c.respuestas || []).map((r: any) => ({ ...r, audioUrl: m.get(r.audio_path) || null })) });
}

async function listCandidatos(url: URL) {
  const puesto_id = url.searchParams.get('puesto_id');
  if (url.searchParams.get('lite') === '1') return await listLite(puesto_id);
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

// ---- Acento y seguridad al hablar: escucha a ciegas (sin nombre, pais ni CV) ----
const PROMPT_VOZ = `Eres un fonetista experto en acentos del ingles. Escucha la VOZ y di que acento tiene al hablar.
IGNORA por completo lo que la persona DICE (nombre, pais, trabajo, tema): puede no coincidir con su acento. Juzga unicamente los SONIDOS. No supongas ninguna nacionalidad de antemano. Las voces pueden ser grabadas o sinteticas: evalualas igual.
Primero anota la evidencia que de verdad oyes, con palabras concretas del audio:
- Americano: pronuncia la R al final de silaba (work, customer), T suave entre vocales (better suena "bedder"), "can't" con la A de "cat", silabas reducidas.
- Britanico (Inglaterra): no pronuncia la R final, T clara o golpe de glotis, "can't" con A larga, diptongos ingleses en "go/home", y SI reduce silabas (schwa: "customer", "support", "to", "and").
- Nigeriano: no pronuncia la R final, pero NO reduce silabas (cada silaba casi con el mismo peso), TH como T/D ("dis", "tink"), vocal pura en "go/face", "work/first" con vocal "o"/"e", ship/sheep iguales, tono melodico. La diferencia con el britanico NO es la R: es la falta de reduccion y las vocales puras.
Despues:
- acento: el que predomina.
- carga: del 1 al 10, que tan cargado se oye el acento NIGERIANO comparado con OTROS nigerianos. Usa toda la escala: 1 = no se le oye nada; 2-3 = muy ligero, habria que fijarse; 4-5 = ligero, diccion de locutor o de alguien que estudio o vivio fuera; 6-7 = el tipico de un profesionista de Lagos; 8-9 = cargado; 10 = tan cargado que cuesta entenderle. Si el acento no es nigeriano, pon 1.
- tira_a: si ademas tiene rasgos claros y REPETIDOS de otro acento (por ejemplo pronuncia varias R y T a la americana), dilo; si no, "Ninguno".
- seguridad: Alta, Media o Baja.
- explicacion: una sola frase corta en espanol sencillo, sin terminos tecnicos, con una o dos palabras de ejemplo.
Ademas juzga COMO SUENA de seguro al hablar (solo por la voz; el acento, la gramatica y el contenido NO cuentan):
- evidencia_seguridad: anota lo que oyes: pausas largas a media frase, "um/uh", palabras repetidas o frases que vuelve a empezar, voz temblorosa o que se apaga, prisa, risa nerviosa; o al contrario voz firme, volumen parejo, ritmo constante, energia. Hablar pausado NO es nerviosismo.
- confianza: del 1 al 10, usando toda la escala: 1-3 = duda casi todo el tiempo; 4-5 = titubea seguido; 6-7 = normal, con algunos titubeos; 8 = seguro; 9-10 = muy seguro, con presencia, como alguien con anos en el telefono.
- nervios: "No", "Un poco" o "Mucho".
- leyendo: true solo si suena claramente a que esta leyendo un texto (tono plano y parejo, sin titubeos naturales, frases de libro); eso NO es confianza.
- explicacion_seguridad: una sola frase corta en espanol sencillo que diga que se oye.
Si no hay voz en ingles suficiente, pon "No evaluable".`;
const sTxt = { type: 'STRING' }, sInt = { type: 'INTEGER' }, sEnum = (e: string[]) => ({ type: 'STRING', enum: e });
const PROPS_VOZ = {
  evidencia_americano: sTxt, evidencia_britanico: sTxt, evidencia_nigeriano: sTxt,
  acento: sEnum(['Americano', 'Britanico', 'Nigeriano', 'Otro', 'No evaluable']), carga: sInt,
  tira_a: sEnum(['Ninguno', 'Americano', 'Britanico', 'Nigeriano']), seguridad: sEnum(['Alta', 'Media', 'Baja']), explicacion: sTxt,
  evidencia_seguridad: sTxt, confianza: sInt, nervios: sEnum(['No', 'Un poco', 'Mucho']), leyendo: { type: 'BOOLEAN' }, explicacion_seguridad: sTxt,
};
const SCHEMA_VOZ = { type: 'OBJECT', properties: PROPS_VOZ, required: Object.keys(PROPS_VOZ), propertyOrdering: Object.keys(PROPS_VOZ) };

// El oido del dueño manda sobre el detector: guarda su correccion y deja lo que dijo la IA en *_ia para calibrar.
const ACENTOS: Record<string, { acento: string; carga: number }> = {
  americano: { acento: 'Americano', carga: 1 }, bajo: { acento: 'Nigeriano', carga: 5 },
  medio: { acento: 'Nigeriano', carga: 6.5 }, fuerte: { acento: 'Nigeriano', carga: 8 },
};
async function corregirAcento(id: string, valor: string) {
  const nuevo = Object.hasOwn(ACENTOS, valor) ? ACENTOS[valor] : null;
  must(!!nuevo, 'Acento inválido.', 400);
  const { data: c, error } = await admin.from('reclu_candidatos').select('voz').eq('id', id).single();
  must(!error && c, 'No se encontró el candidato.', 404);
  must(!!c!.voz, 'Este candidato todavía no tiene análisis de voz.', 409);
  const v = c!.voz;
  const voz = { ...v, ...nuevo, acento_ia: v.acento_ia ?? v.acento, carga_ia: v.carga_ia ?? v.carga, corregido_por: 'Hector', corregido_el: new Date().toISOString() };
  const { error: e } = await admin.from('reclu_candidatos').update({ voz }).eq('id', id);
  must(!e, 'No se pudo guardar el acento.', 503);
  return { ok: true, voz };
}

async function escucharVoz(id: string, actor: string) {
  const { data: c, error } = await admin.from('reclu_candidatos').select('respuestas,voz').eq('id', id).single();
  must(!error && c, 'No se encontró el candidato.', 404);
  // Se salta la presentacion (ahi dicen de donde son) y usa las 3 respuestas siguientes; si no hay, la presentacion.
  const paths = (c!.respuestas || []).map((r: any) => r.audio_path);
  const orden = [...paths.slice(1), paths[0]].filter(Boolean);
  const parts: any[] = []; let total = 0;
  for (const path of orden) {
    if (parts.length === 3) break;
    const { data: blob } = await admin.storage.from('reclu-audios').download(path);
    if (!blob || blob.size < 8000 || total + blob.size > 12 * 1024 * 1024) continue;
    total += blob.size;
    parts.push({ inlineData: { mimeType: blob.type?.startsWith('audio/') ? blob.type : 'audio/webm', data: encodeBase64(new Uint8Array(await blob.arrayBuffer())) } });
  }
  must(parts.length > 0, 'Este candidato no tiene audios.', 422);
  parts.push({ text: PROMPT_VOZ });
  const job = await startJob(id, actor);
  try {
    // Dos escuchas independientes: el acento solo se afirma si coinciden.
    const [a, b] = await Promise.all([0, 1].map(async () => JSON.parse(await geminiCall(parts, SCHEMA_VOZ, 'voice', job))));
    const media = (x: number, y: number) => Math.round((Math.min(10, Math.max(1, x)) + Math.min(10, Math.max(1, y))) * 5) / 10;
    const grado = ['No', 'Un poco', 'Mucho'];
    const voz = {
      acento: a.acento === b.acento ? a.acento : 'No seguro',
      carga: media(a.carga, b.carga),
      tira_a: a.tira_a === b.tira_a ? a.tira_a : 'Ninguno',
      explicacion: a.explicacion,
      confianza: media(a.confianza, b.confianza),
      nervios: grado[Math.floor((grado.indexOf(a.nervios) + grado.indexOf(b.nervios)) / 2)] || 'No',
      leyendo: !!(a.leyendo && b.leyendo),
      explicacion_seguridad: a.explicacion_seguridad,
      fecha: new Date().toISOString(),
    };
    const antes = c!.voz;
    if (antes?.corregido_por) Object.assign(voz, { acento_ia: voz.acento, carga_ia: voz.carga, acento: antes.acento, carga: antes.carga, corregido_por: antes.corregido_por, corregido_el: antes.corregido_el });
    const { error: e } = await admin.from('reclu_candidatos').update({ voz }).eq('id', id);
    must(!e, 'No se pudo guardar el análisis de voz.', 503);
    await admin.from('reclu_ai_jobs').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', job);
    return { ok: true, voz };
  } catch (e) {
    await admin.from('reclu_ai_jobs').update({ status: 'failed', completed_at: new Date().toISOString() }).eq('id', job);
    throw e;
  }
}

async function evaluarCandidato(id: string, actor: string, opts: { force?: boolean } = {}) {
  const { data: c, error } = await admin.from('reclu_candidatos').select('*').eq('id', id).single();
  if (error || !c) return { ok: false, reason: 'no_encontrado' };
  if (c.evaluacion && !opts.force) return { ok: true, skipped: true };
  const { data: puesto, error: pe } = await admin.from('reclu_puestos').select('*').eq('id', c.puesto_id).single();
  if (pe || !puesto) return { ok: false, reason: 'sin_puesto' };
  let cvEval: any = null;
  if (c.cv_path) {
    const { data: blob, error: be } = await admin.storage.from('reclu-cvs').download(c.cv_path);
    if (!be && blob && blob.size <= LIMITS.cv) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      cvEval = c.cv_mime === 'application/pdf' ? { kind: 'pdf', base64: encodeBase64(bytes) } : { kind: 'texto', texto: new TextDecoder().decode(bytes) };
    }
  } else if (c.cv_texto) cvEval = { kind: 'texto', texto: c.cv_texto };
  const job = await startJob(id, actor);
  try {
    const respuestas = c.respuestas || [];
    must(respuestas.length <= LIMITS.questions, 'Demasiadas respuestas.');
    const evalAudio = String(puesto.instrucciones || '').includes('EVALUAR_INGLES_AUDIO');
    const audios: { mime: string; b64: string }[] = [];
    // Transcribe todos los audios en paralelo (mucho mas rapido que uno por uno).
    await Promise.all(respuestas.map(async (r: any, idx: number) => {
      if (!r.audio_path) return;
      if (r.transcripcion && !evalAudio) return;
      const { data: blob, error: be } = await admin.storage.from('reclu-audios').download(r.audio_path);
      if (be || !blob || blob.size > LIMITS.audio) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!r.transcripcion) r.transcripcion = (await transcribe(bytes, blob.type, job)).slice(0, LIMITS.text);
      if (evalAudio && idx < 5) audios.push({ mime: (blob.type && blob.type.startsWith('audio/')) ? blob.type : 'audio/webm', b64: encodeBase64(bytes) });
    }));
    await admin.from('reclu_candidatos').update({ respuestas }).eq('id', id);
    const evaluacion = await evaluate(respuestas, puesto, cvEval, job, audios);
    const transcripcion = respuestas.map((r: any, i: number) => `[P${i+1}] ${r.pregunta}\n${r.transcripcion}`).join('\n\n');
    const { error: saveError } = await admin.from('reclu_candidatos').update({ evaluacion, respuestas, transcripcion }).eq('id', id);
    must(!saveError, 'No se pudo guardar la evaluación.', 503);
    await admin.from('reclu_ai_jobs').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', job);
    if (evalAudio && !c.voz) await escucharVoz(id, actor).catch(() => console.error(JSON.stringify({ service: 'reclu', error: 'voz_failure', id })));
    return { ok: true };
  } catch (e) {
    await admin.from('reclu_ai_jobs').update({ status: 'failed', completed_at: new Date().toISOString() }).eq('id', job);
    throw e;
  }
}

async function reevaluar(url: URL, user: string) {
  must(Deno.env.get('RECLU_AI_ENABLED') === 'true', 'Evaluaciones pausadas por seguridad.', 503);
  const id = url.searchParams.get('id');
  must(!!id, 'Falta id.', 400);
  await rate('ai-user-' + user, 300, 86400);
  return j(await evaluarCandidato(String(id), user, { force: true }));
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
  const origin = req.headers.get('origin');
  if (origin && !ALLOWED_ORIGINS.has(origin)) return j({ error: 'Origen no autorizado.' }, 403);
  if (req.method === 'OPTIONS') return withCors(new Response('ok', { headers: CORS }), origin);
  const url = new URL(req.url);
  const action = url.searchParams.get('action') || 'config';
  const method = req.method;
  const res = await (async (): Promise<Response> => {
   try {
    if (method === 'POST') req = await boundedRequest(req, action === 'aplicar' ? LIMITS.body : 65536);
    const c = await cfg();
    if (action === 'config') return j({ login: 'email' });
    if (action === 'puesto' && method === 'GET') { const id = url.searchParams.get('id'); const { data } = await admin.from('reclu_puestos').select('id,titulo,descripcion,preguntas,activo,idioma').eq('id', id).single(); return j(data || {}); }
    if (action === 'aplicar' && method === 'POST') return await aplicar(req);
    if (action === 'login' && method === 'POST') return await login(req);
    if (action === 'verificar' && method === 'POST') return await login(req, true);
    let user = 'panel'; try { user = await actor(req); } catch { /* Panel abierto: acceso sin login por decisión del dueño. */ }
    if (action === 'puestos' && method === 'GET') { const { data } = await admin.from('reclu_puestos').select('*').order('created_at', { ascending: true }); return j(data || []); }
    if (action === 'guardar_puesto' && method === 'POST') { const b = await req.json(); const pais = b.pais_cc === undefined ? {} : { pais_cc: String(b.pais_cc || '').replace(/\D/g, '').slice(0, 4) || null }; if (b.id) { const { data } = await admin.from('reclu_puestos').update({ titulo: b.titulo, descripcion: b.descripcion ?? '', instrucciones: b.instrucciones, preguntas: b.preguntas, activo: b.activo ?? true, ...pais }).eq('id', b.id).select().single(); return j(data); } const { data } = await admin.from('reclu_puestos').insert({ titulo: b.titulo, descripcion: b.descripcion ?? '', instrucciones: b.instrucciones, preguntas: b.preguntas, ...pais }).select().single(); return j(data); }
    if (action === 'borrar_puesto' && method === 'POST') { await admin.from('reclu_puestos').delete().eq('id', url.searchParams.get('id')); return j({ ok: true }); }
    if (action === 'estado' && method === 'POST') { const b = await req.json().catch(() => ({})); const id = url.searchParams.get('id'); const est = String((b as any).estado || '').trim(); if (!['nuevo','visto','contactado'].includes(est)) return j({ error: 'estado invalido' }, 400); await admin.from('reclu_candidatos').update({ estado: est }).eq('id', id); return j({ ok: true }); }
    if (action === 'decision' && method === 'POST') { const b = await req.json().catch(() => ({})); const id = url.searchParams.get('id'); const dec = String((b as any).decision || '').trim(); if (!['procesar','tal_vez','rechazado',''].includes(dec)) return j({ error: 'decision invalida' }, 400); await admin.from('reclu_candidatos').update({ decision: dec || null }).eq('id', id); return j({ ok: true }); }
    if (action === 'acento' && method === 'POST') { const b = await req.json().catch(() => ({})); return j(await corregirAcento(String(url.searchParams.get('id') || ''), String((b as any).acento || ''))); }
    if (action === 'candidato' && method === 'GET') return await unCandidato(url);
    if (action === 'candidatos' && method === 'GET') return await listCandidatos(url);
    if (action === 'voz' && method === 'POST') { must(Deno.env.get('RECLU_AI_ENABLED') === 'true', 'Evaluaciones pausadas por seguridad.', 503); await rate('ai-voz-' + user, 600, 86400); return j(await escucharVoz(String(url.searchParams.get('id') || ''), user)); }
    if (action === 'reevaluar' && method === 'POST') return await reevaluar(url, user);
    if (action === 'borrar' && method === 'POST') return await borrar(url);
    if (action === 'visto' && method === 'POST') return await vista(req);
    return j({ error: 'Accion no encontrada' }, 404);
   } catch (e) {
    if (e instanceof HttpError) return j({ error: e.message }, e.status);
    console.error(JSON.stringify({ service: 'reclu', action, error: 'internal_failure' }));
    return j({ error: 'No se pudo completar la operación.' }, 500);
   }
  })();
  return withCors(res, origin);
});
