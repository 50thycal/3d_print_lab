import {createHash} from 'node:crypto';
import { chatPath, startBuild } from '../subscription/workspace.js';
import { privateStore } from '../subscription/private-store.js';
import { enqueue, name, store } from '../subscription/checkpoint-smoke.js';
export default async function handler(req,res){
  const q=new URL(req.url,'https://localhost').searchParams;
  res.setHeader('Cache-Control','no-store');
  if(process.env.VERCEL_ENV!=='preview'||createHash('sha256').update(q.get('key')||'').digest('hex')!=='ec5ec5a108ae03656b9017350f0195705f52fe35c25f9d3d23b66c8159fa2f08')return res.status(404).end();
  try {
    if(q.get('action')==='start' && !(await store.read(chatPath(name)))) {
      await startBuild(store,enqueue,{id:name,chat:{id:name,updated:Date.now(),messages:[],versions:[],selected:-1},
        input:{stage:'build',description:'Make a small bean just for a quick test. Use a smoothly curved bean shape about 25 mm long with a small flat base.',prototype:false},
        planning:{}});
    }
    const chat=(await store.read(chatPath(name)))?.data;
    const version=chat?.versions[chat.selected];
    const last=chat?.messages.findLast(message => message.role==='assistant');
    const preview = version?.asset ? await privateStore.asset('printlab/assets/'+version.asset+'.preview.json') : null;
    const stl = version?.asset ? await privateStore.asset('printlab/assets/'+version.asset+'.stl') : null;
    const mesh = preview?.stream ? await new Response(preview.stream).json() : null;
    const bytes = stl?.stream ? (await new Response(stl.stream).arrayBuffer()).byteLength : 0;
    return res.status(200).json({phase:chat?.pending?.phase,done:Boolean(chat&&!chat.pending),version:version?.name,
      planner:last?.planningModel,builder:last?.model,issues:last?.issues,solidCount:mesh?.solidCount,stlBytes:bytes});
  } catch(error){ return res.status(500).json({kind:error.name,code:error.code}); }
}
