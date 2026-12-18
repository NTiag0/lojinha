import test from 'node:test';
import assert from 'node:assert/strict';
import {backupStream} from '../cloudflare/backup.js';

test('streamed backups preserve image bytes across arbitrary chunk boundaries', async () => {
  const bytes=Uint8Array.from({length: 1031}, (_,index)=>index%251);
  const key='a'.repeat(64);
  const images={async getWithMetadata(requested){
    assert.equal(requested,key);
    let offset=0;
    return {metadata:{contentType:'image/png'},value:new ReadableStream({pull(controller){
      if(offset===bytes.length){controller.close();return;}
      const end=Math.min(offset+7,bytes.length);
      controller.enqueue(bytes.slice(offset,end));offset=end;
    }})};
  }};
  const manifest={version:1,settings:{company:'HC'},records:{products:[
    {id:'1',name:'Produto',photo:'/api/photos/'+key},
    {id:'2',name:'Sem foto'}
  ],entries:[{id:'3',value:100,paid:true}]}};
  const result=JSON.parse(await new Response(backupStream(manifest,images)).text());
  assert.equal(result.records.products[0].photo,'data:image/png;base64,'+Buffer.from(bytes).toString('base64'));
  assert.deepEqual(result.records.entries,manifest.records.entries);
  assert.deepEqual(result.settings,manifest.settings);
  assert.equal(result.records.products[1].photo,undefined);
  assert.equal(result.auth,undefined);
});
