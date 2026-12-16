import { p } from './_lib.mts'
const ID='7d0e5272-04e3-4d8a-9748-d4dda9050712'; let free=0
for(let i=0;i<320;i++){ const l=await p.sectionLock.findMany({where:{documentId:ID}}); const live=l.filter((x:any)=>Date.now()-x.lastHeartbeatAt.getTime()<90000); if(i%30===0||!live.length)console.log(new Date().toISOString(),'all',l.length,'live',live.map((x:any)=>x.sectionId).join(',')); free=live.length?0:free+1; if(free>=3){console.log('FREE');break} await new Promise(r=>setTimeout(r,20000)) }
await p.$disconnect()
