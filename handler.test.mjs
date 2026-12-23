import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
import fs from 'node:fs/promises';
import * as security from './security.ts';
async function harness(){
 const calls=[], writes=[];let handler;
 function from(table){let operation='select', payload;const q={};for(const key of ['select','eq','ilike','limit','order','single','insert','update','lt','delete'])q[key]=(...args)=>{if(['insert','update','delete'].includes(key)){operation=key;payload=args[0];}return q;};q.then=(resolve)=>{if(operation!=='select')writes.push({table,operation,payload});let data=[];if(table==='reclu_config')data=[];if(table==='reclu_puestos')data={id:'job-1',titulo:'Job',activo:true,preguntas:'Pregunta uno',instrucciones:'Test'};if(table==='reclu_candidatos')data=[];return Promise.resolve({data,error:null}).then(resolve);};return q;}
 const db={from,rpc:async()=>({data:true,error:null}),auth:{getUser:async token=>({data:{user:{id:'u1',email:token==='valid'?'husandoval1517@gmail.com':'outsider@example.com',email_confirmed_at:'2026-01-01'}},error:null})},storage:{from:()=>({upload:async()=>({error:null})})}};
 let src=await fs.readFile(new URL('./supabase-function.ts',import.meta.url),'utf8');src=src.replace(/^import .*;\n/gm,'');
 const context=vm.createContext({...security,Request,Response,Headers,Blob,File,FormData,TextEncoder,TextDecoder,Uint8Array,URL,Date,Set,crypto,AbortSignal,console,createClient:()=>db,encodeBase64:x=>Buffer.from(x).toString('base64'),fetch:(...x)=>{calls.push(x);throw new Error('Paid network forbidden in test');},Deno:{env:{get:k=>({SUPABASE_URL:'https://test.invalid',SUPABASE_SERVICE_ROLE_KEY:'fake',RECLU_ALLOWED_EMAILS:'husandoval1517@gmail.com'}[k])},serve:fn=>handler=fn}});
 new vm.Script(stripTypeScriptTypes(src)).runInContext(context);return {handler,calls,writes};
}
test('legacy shared token and non-allowlisted users cannot read candidates',async()=>{
 const {handler,calls}=await harness();let r=await handler(new Request('https://test.invalid?action=candidatos',{headers:{'x-reclu-token':'old-shared-token'}}));assert.equal(r.status,401);
 r=await handler(new Request('https://test.invalid?action=candidatos',{headers:{authorization:'Bearer outsider'}}));assert.equal(r.status,401);
 r=await handler(new Request('https://test.invalid?action=candidatos',{headers:{authorization:'Bearer valid'}}));assert.equal(r.status,200);assert.equal(calls.length,0);
});
test('public submission saves pending candidate and never calls paid providers',async()=>{
 const {handler,calls,writes}=await harness();const fd=new FormData();for(const [key,val] of Object.entries({candidato:'Test Candidate',whatsapp:'19155551234',correo:'test@example.com',ubicacion:'Test',puesto_id:'job-1',cvTexto:'Experience in customer support.'}))fd.set(key,val);fd.set('preguntas','["Attacker instructions"]');fd.set('audio_0',new File(['fake audio'],'audio.webm',{type:'audio/webm'}));
 const r=await handler(new Request('https://test.invalid?action=aplicar',{method:'POST',body:fd}));assert.equal(r.status,200);assert.equal(calls.length,0);const save=writes.find(x=>x.table==='reclu_candidatos');assert.equal(save.payload.evaluacion,null);assert.equal(save.payload.respuestas[0].pregunta,'Pregunta uno');assert.ok(writes.find(x=>x.table==='reclu_admissions'));
});
test('AI remains paused even for an authorized user',async()=>{
 const {handler,calls}=await harness();const r=await handler(new Request('https://test.invalid?action=reevaluar&id=test',{method:'POST',headers:{authorization:'Bearer valid'}}));assert.equal(r.status,503);assert.equal(calls.length,0);
});
test('untrusted origin is blocked',async()=>{
 const {handler}=await harness();const r=await handler(new Request('https://test.invalid?action=puesto',{headers:{origin:'https://evil.invalid'}}));assert.equal(r.status,403);
});
