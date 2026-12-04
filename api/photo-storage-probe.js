import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { get, head, put, del } from '@vercel/blob';
const target='printlab/jobs/80f5a4eb-209e-4d7b-8141-9ffe16096154.json';
const opt={access:'private',useCache:false};
function reason(e){return {kind:e?.name,code:e?.code,status:e?.status,message:e?.message?.replace(/https?:\/\/[^\s]+/g,'[url]').slice(0,220)};}
async function test(path){
 const meta=await head(path).catch(reason);
 const read=async (identity) => {
 try {
   const r=await get(path,{...opt,...(identity && {headers:{'accept-encoding':'identity'}}),abortSignal:AbortSignal.timeout(15000)});
   if(!r)return {exists:false};
   const buf=await new Response(r.stream).arrayBuffer(); const v=JSON.parse(Buffer.from(buf).toString());
   return {bytes:buf.byteLength,encoding:r.headers.get('content-encoding'),etagMatches:r.blob.etag===meta.etag,phase:v.phase,imageBytes:v?.input?.image?.length,chatId:v.chatId};
 } catch(e){return reason(e);}
 };
 return {head:{bytes:meta.size,kind:meta.kind,type:meta.contentType},identity:await read(true),default:await read(false)};
}
export default async function handler(req,res){
 const q=new URL(req.url,'https://localhost').searchParams;
 if(process.env.VERCEL_ENV!=='preview'||createHash('sha256').update(q.get('key')||'').digest('hex')!=='9d87bf3a40ec5a8be29b8b054002641a1313a6da3331c0d962f5dd9d56fad58f')return res.status(404).end();
 res.setHeader('Cache-Control','no-store');
 if(q.get('status')==='job') return res.status(200).json(await test(target));
 const results=await Promise.all([250000,420000,750000,900000,1200000,1800000,2200000].map(async size=>{
 const path='printlab-diagnostics/'+randomUUID()+'.json';
 try{await put(path,JSON.stringify({input:{image:randomBytes(size).toString('base64')}}),{access:'private',contentType:'application/json',addRandomSuffix:false});return {size,...await test(path)};}catch(e){return {size,...reason(e)};}finally{await del(path).catch(()=>{});}
 }));
 return res.status(200).json(results);
}
