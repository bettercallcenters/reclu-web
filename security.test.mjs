import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {email,phone,audioIndex,questions,boundedRequest,LIMITS} from './security.ts';

test('normalizes identity and rejects malformed or oversized fields',()=>{
 assert.equal(email(' A@EXAMPLE.COM '),'a@example.com'); assert.equal(phone('+1 (915) 555-1234'),'19155551234');
 assert.equal(questions(Array(16).fill('Pregunta').join('\n')).length,16);assert.equal(audioIndex('audio_15',16),15);
 assert.throws(()=>email('a@x\n.com')); assert.throws(()=>phone('123')); assert.throws(()=>audioIndex('audio_999999',3)); assert.throws(()=>audioIndex('audio_1',1)); assert.throws(()=>questions(Array(21).fill('x').join('\n')));
});
test('bounds streamed body even if Content-Length is missing or dishonest',async()=>{
 const req=new Request('https://example.com',{method:'POST',body:'x'.repeat(100),headers:{'content-length':'1'}});
 await assert.rejects(boundedRequest(req,20),e=>e.status===413);
 const small=await boundedRequest(new Request('https://example.com',{method:'POST',body:'safe'}),20);assert.equal(await small.text(),'safe');
});
test('database policy is default-deny, atomic, persistent and private',async()=>{
 const db=new PGlite();await db.exec('create role anon; create role authenticated; create role service_role;');
 const sql=await fs.readFile(new URL('./security.sql',import.meta.url),'utf8'); await db.exec(sql);await db.exec(sql);
 const call=key=>db.query("select reclu_ai_reserve('reclu','evaluation',$1,'user-1','candidate-1','claude-opus-4-8') as id",[key]);
 await assert.rejects(call('paused'),/AI_PAUSED/);
 await db.exec("update reclu_ai_policy set enabled=true,daily_limit=2,monthly_limit=2,concurrent_limit=1 where service='reclu'");
 const results=await Promise.allSettled([call('same'),call('same')]); assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 await assert.rejects(call('different'),/AI_QUOTA/);
 await db.exec("update reclu_ai_jobs set status='failed'");
 await assert.rejects(call('same'),/AI_DUPLICATE/);await call('second');await db.exec("update reclu_ai_jobs set status='completed'");await assert.rejects(call('third'),/AI_QUOTA/);
 const rate=()=>db.query("select reclu_rate('login-test',2,3600) as ok");assert.equal((await rate()).rows[0].ok,true);assert.equal((await rate()).rows[0].ok,true);assert.equal((await rate()).rows[0].ok,false);
 const values="('00000000-0000-0000-0000-000000000001','job','e','p')";
 await db.exec('insert into reclu_admissions values '+values);
 await assert.rejects(db.exec("insert into reclu_admissions(id,puesto_id,email_hash,phone_hash) values ('00000000-0000-0000-0000-000000000002','job','e','p2')"),/unique/);
 await db.exec('set role anon');await assert.rejects(db.query('select * from reclu_ai_jobs'),/permission denied/);await assert.rejects(call('bypass'),/permission denied/);await db.exec('reset role');await db.close();
});
test('browser scripts parse and contain no shared panel credential',async()=>{
 for(const name of ['index.html','aplicar.html']){
 const html=await fs.readFile(new URL(name,import.meta.url),'utf8');const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];for(const x of scripts)new vm.Script(x[1]);
 assert.doesNotMatch(html,/const TOKEN=|x-reclu-token/);
 }
});
test('public application path has no paid integrations and legacy authentication is removed',async()=>{
 const s=await fs.readFile(new URL('./supabase-function.ts',import.meta.url),'utf8');const apply=s.slice(s.indexOf('async function aplicar('),s.indexOf('async function listCandidatos'));
 assert.doesNotMatch(apply,/await (evaluate|transcribe|enviarCorreo|notificarWhatsApp)/);assert.doesNotMatch(s,/c\.panel_token|validCode|sesionValida|c\.anthropic_key/);assert.match(s,/const user = await actor\(req\)/);assert.match(s,/RECLU_AI_ENABLED.*true/);
});
