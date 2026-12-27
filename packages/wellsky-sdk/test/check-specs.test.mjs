import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {checkSpecs} from '../scripts/check-specs.mjs';

test('Swagger checks both replacement URLs and distinguishes drift from outages',async()=>{
  const urls=[];
  const result=await checkSpecs(async (url,init)=>{
    urls.push(url);
    assert.equal(init.redirect,'error');
    assert.ok(init.signal instanceof AbortSignal);
    return url.includes('/v2/') ? new Response(readFileSync(new URL('../specs/v2.json',import.meta.url)))
      : Response.json({openapi:'3.0.1',paths:{'/new':{}}});
  });
  assert.deepEqual(urls,['v2','v3'].map(v=>'https://csapi.wellsky.com/client-api-prod/swagger/'+v+'/swagger.json'));
  assert.deepEqual(result,[{version:'v2',status:'match'},{version:'v3',status:'drift'}]);
  for(const failure of [()=>{throw Error('private');},()=>new Response('private',{status:503}),()=>new Response('private'),()=>Response.json({})]){
    const results=await checkSpecs(failure);
    assert.deepEqual(results.map(r=>r.status),['unavailable','unavailable']);
    assert.doesNotMatch(JSON.stringify(results),/private/);
  }
});
