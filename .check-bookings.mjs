import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
class BlobPreconditionFailedError extends Error {}
const files = new Map();
mock.module('@vercel/blob', {namedExports:{
 BlobPreconditionFailedError,
 async get(key,opts) {
  assert.equal(opts.useCache,false); assert.equal(opts.access,'private');
  const item=files.get(key); await tick();
  return item && {stream:new Response(item.data).body,blob:{etag:item.etag}};
 },
 async put(key,data,opts) {
  await tick(); const current=files.get(key);
  if (current && (!opts.allowOverwrite || current.etag!==opts.ifMatch)) throw new BlobPreconditionFailedError();
  files.set(key,{data,etag:crypto.randomUUID()});
 }
}});
const {default:api}=await import('./api/bookings.js');
const day=new Date(Date.now()+14*86400000).toISOString().slice(0,10);
const url='https://l105-hood-booking.vercel.app/api/bookings?start='+day;
const send=(method,cookie,body)=>api.fetch(new Request(url,{method, headers:{origin:new URL(url).origin, ...(cookie?{cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}));
const session=async()=>(await send('GET')).headers.get('set-cookie').split(';')[0];
const [a,b]=await Promise.all([session(),session()]);
const slot={name:'QA',day,start:705,end:720};
const res=await Promise.all([send('POST',a,slot),send('POST',b,slot)]);
assert.deepEqual(res.map(r=>r.status).sort(),[201,409]);
const winner=res[0].status===201?a:b,other=winner===a?b:a;
const id=(await (res.find(r=>r.status===201)).json()).id;
const viewed=await (await send('GET',other)).json();assert.equal(viewed.bookings.length,1);
assert.deepEqual(viewed.bookings[0],{id,day:slot.day,start_min:705,end_min:720,name:'QA',mine:false});
assert.equal((await send('DELETE',other,{day:slot.day,id})).status,404);
assert.equal((await send('DELETE',winner,{day:slot.day,id})).status,200);
assert.equal((await (await send('GET',other)).json()).bookings.length,0);
console.log('Passed isolated booking sessions, concurrent conflicts, owner-only cancellation and shared removal');
