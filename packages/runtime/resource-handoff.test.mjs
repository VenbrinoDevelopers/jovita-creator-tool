import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Ajv } from 'ajv';
import { resourceReference, resourceInput, resourceOutput, readResourceContract,
  validateResourceSchema, resourceFromAttachment, prepareResourceInputs } from './index.js';

const file = resourceInput({kind:'image'});
test('file schemas remain strict draft-7 schemas and references contain no URLs', () => {
  const ajv = new Ajv({strict:true});
  assert.equal(ajv.compile(file)(resourceReference('attachment-1')),true);
  assert.equal(ajv.compile(file)({...resourceReference('attachment-1'),url:'https://example.com/file'}),false);
  assert.equal(ajv.compile(resourceOutput({kind:'image',mimeType:'image/png'}))('https://cdn.example.com/result'),true);
  assert.deepEqual(readResourceContract(file),{direction:'input',kind:'image',delivery:'url',maxBytes:20971520,urlTtlSeconds:3600});
  assert.throws(()=>resourceReference('/work/file.png'));
  assert.throws(()=>resourceOutput({kind:'image',mimeType:'application/pdf'}));
  assert.throws(()=>resourceInput({kind:'image',urlTtlSeconds:999999}));
});
test('hidden or wrongly directed resource contracts are rejected before publication',()=>{
  assert.equal(validateResourceSchema({type:'array',items:file},'input'),1);
  assert.throws(()=>validateResourceSchema({anyOf:[file]},'input'),/Ambiguous/);
  assert.throws(()=>validateResourceSchema({definitions:{hidden:file}},'input'),/Ambiguous/);
  assert.throws(()=>validateResourceSchema(file,'output'),/Ambiguous/);
  assert.throws(()=>validateResourceSchema({$comment:'jovita:resource:v1:bad'},'input'));
});
test('attached paths resolve automatically; edited, unregistered and outside files cannot be handed off',async()=>{
  const root=await mkdtemp(join(tmpdir(),'jovita-resource-test-'));
  const outside=await mkdtemp(join(tmpdir(),'jovita-resource-outside-'));
  try{
    await mkdir(join(root,'.jovita/inbox'),{recursive:true});
    const path=join(root,'photo.png');const bytes=Buffer.from('original owned bytes');
    await writeFile(path,bytes);
    await writeFile(join(root,'.jovita/inbox/.manifest.json'),JSON.stringify({entries:[{
      attachmentId:'photo-1',path:'photo.png',cached:true,kind:'image',size:bytes.length,
      sha256:createHash('sha256').update(bytes).digest('hex')
    }]}));
    const schema={type:'object',properties:{photos:{type:'array',items:file}}};
    assert.deepEqual(await prepareResourceInputs(schema,{photos:['photo.png',resourceReference('photo-2')]},root),
      {photos:[resourceReference('photo-1'),resourceReference('photo-2')]});
    await assert.rejects(()=>resourceFromAttachment('https://cdn.example.com/a.png',root));
    await writeFile(join(root,'other.png'),bytes);
    await assert.rejects(()=>resourceFromAttachment('other.png',root),/not an unambiguous attachment/);
    await writeFile(join(outside,'secret.png'),bytes);await symlink(join(outside,'secret.png'),join(root,'escape.png'));
    await assert.rejects(()=>resourceFromAttachment('escape.png',root),/outside/);
    await writeFile(path,Buffer.from('changed owned bytes!'));
    await assert.rejects(()=>resourceFromAttachment('photo.png',root),/changed/);
  }finally{await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});
