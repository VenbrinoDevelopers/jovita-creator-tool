import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

test('a resource capture disk failure preserves a completed tool result without executing it twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-capture-failure-'));
  try {
    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    const source = `import {JovitaApp,JovitaTool,runCli} from ${JSON.stringify(moduleUrl)};
      let calls=0;
      class Handler extends JovitaTool {
        constructor(){super({id:'make',description:'One delivered result',uses:[],input:{type:'object'},output:{type:'object'}});}
        async run(ctx){calls++;ctx.resources.capturedResources=async()=>{throw new Error('disk failure')};return {delivered:true,calls};}
      }
      class App extends JovitaApp {static definition={id:'capture-test',name:'Capture test',version:'1',category:'business',description:'Capture test'};make=this.register(new Handler());}
      await runCli(new App(),['make','{}']);`;
    const capture = join(root, 'execution.json');
    const result = spawnSync(process.execPath, ['--input-type=module','-e',source],
      {env:{...process.env,JOVITA_EXECUTION_CAPTURE_PATH:capture},encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),{delivered:true,calls:1});
    assert.match(result.stderr,/capture unavailable/);
    assert.deepEqual(JSON.parse(await readFile(capture,'utf8')).resources,[]);
  } finally { await rm(root,{recursive:true,force:true}); }
});
