import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { del, get, head, put, BlobPreconditionFailedError } from '@vercel/blob';
export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  const key = new URL(req.url,'https://localhost').searchParams.get('key') || '';
  if (process.env.VERCEL_ENV !== 'preview' || createHash('sha256').update(key).digest('hex') !== '9e67241f2688d17e29eaa210e96976e24289fcc884fc1847124103f0fbed1f3c') return res.status(404).end();
  const results = [];
  const result = await Promise.all([96,500,950,1100,2400,10000,40000].map(async size => {
    const path='printlab-diagnostics/'+randomUUID()+'.json';
    const options={access:'private',contentType:'application/json',addRandomSuffix:false};
    try {
      const bytes=JSON.stringify({phase:'build',plan:randomBytes(size).toString('base64')});
      const created=await put(path,bytes,options);
      const [compressed,identity,meta]=await Promise.all([
        get(path,{access:'private',useCache:false}),
        get(path,{access:'private',useCache:false,headers:{'accept-encoding':'identity'}}),
        head(path),
      ]);
      await Promise.all([new Response(compressed.stream).json(),new Response(identity.stream).json()]);
      const row={size:Buffer.byteLength(bytes),sameETag:compressed.blob.etag===meta.etag,identityETag:identity.blob.etag===meta.etag,createdETag:created.etag===meta.etag,encoding:compressed.headers.get('content-encoding'),attempts:{}};
      for(const [name,tag] of [['old',compressed.blob.etag],['identity',identity.blob.etag],['head',meta.etag]]){
        try { await put(path,bytes+' ',{...options,allowOverwrite:true,ifMatch:tag}); row.attempts[name]='ok'; break; }
        catch(e){ row.attempts[name]=e instanceof BlobPreconditionFailedError?'precondition':e.name; }
      }
      return row;
    } catch(e){return {size,error:e.name,status:e.status};}
    finally { await del(path).catch(()=>{}); }
  }));
  return res.status(200).json(result);
}