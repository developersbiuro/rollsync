'use strict';
/* Owner 2026-12-20: Closed lecture same day Default list me
   Reopen ke sath nazar aye 23:59 tak, gayab na ho. */
delete process.env.MONGO_URI;
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/index');
let server, base, admin;
async function req(m,p,o={}){const r=await fetch(base+p,{method:m,headers:{'Content-Type':'application/json',...(o.token?{Authorization:`Bearer ${o.token}`}:{})},body:o.body?JSON.stringify(o.body):undefined});const t=await r.text();let j=null;try{j=JSON.parse(t)}catch{}return{status:r.status,json:j,text:t}}
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Karachi'});
before(async()=>{await new Promise(r=>{server=app.listen(0,r)});base=`http://127.0.0.1:${server.address().port}`;
 const l=await req('POST','/api/auth/admin-login',{body:{adminId:'admin',password:'Admin#123'}});admin=l.json.token;assert.ok(admin,JSON.stringify(l.json));});
after(()=>server.close());
test('closed today visible in default with reopen; explicit Scheduled filter excludes',async()=>{
 const mk=await req('POST','/api/lectures/makeup',{token:admin,body:{department:'Information Technology',session:'2023-2027',shift:'Evening',subject:'Programming Fundamentals',teacherId:'T-101',date:today(),startTime:'13:30',endTime:'14:20',reason:'closed visible test'}});
 assert.equal(mk.status,200,JSON.stringify(mk.json)); const lec=mk.json.lecture;
 // open+close (date may be future; opened/closed today => reopenDate today)
 let r=await req('POST',`/api/lectures/${lec.id}/open`,{token:admin,body:{}});assert.equal(r.status,200,JSON.stringify(r.json));
 r=await req('POST',`/api/lectures/${lec.id}/close`,{token:admin,body:{markRemainingAbsent:true}});assert.equal(r.status,200,JSON.stringify(r.json));
 const def=await req('GET','/api/lectures/mine?pageSize=200',{token:admin});
 const found=(def.json.lectures||[]).find(x=>x.id===lec.id);
 assert.ok(found,'closed lecture visible in default');assert.equal(found.status,'Closed');
 assert.equal(found.reopenDeadline.canReopenToday,true);assert.equal(found.reopenDeadline.reopenDate,today());
 const sched=await req('GET','/api/lectures/mine?status=Scheduled&all=1&pageSize=200',{token:admin});
 assert.ok(!(sched.json.lectures||[]).some(x=>x.id===lec.id));
 // reopen works same day
 r=await req('POST',`/api/lectures/${lec.id}/reopen`,{token:admin,body:{reason:'test reopen'}});assert.equal(r.status,200,JSON.stringify(r.json));
});
