import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ResourceStore } from '@jovita-ai/runtime';
import { z } from 'zod';
import { defineApp, provider, compileApp, defineRuntimeApp, defineSkillApp, commandTools, JovitaApp, JovitaTool, ToolContext, builtins } from '../dist/index.js';

test('an ordinary creator tool captures its validated structured setup automatically through runCli', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'creator-remix-'));
  try {
    const capturePath = join(directory, 'execution.json');
    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    const inputSchema = { type: 'object', required: ['currency', 'packages'], properties: {
      currency: { type: 'string' }, packages: { type: 'array', items: { type: 'object', required: ['price'],
        properties: { price: { type: 'number' }, title: { type: 'string' } } } },
    } };
    const source = `import {JovitaApp,JovitaTool,runCli} from ${JSON.stringify(moduleUrl)};
      class RateCard extends JovitaTool {
        constructor(){ super({id:'make',description:'Make a rate card',uses:[],
          input:${JSON.stringify(inputSchema)},
          output:{type:'object',properties:{text:{type:'string'}}}}); }
        async run(context,input){return {text:input.currency+': '+input.packages[0].price};}
      }
      class App extends JovitaApp {static definition={id:'unlisted-rate-card',name:'Creator rates',version:'1.0.0',category:'business',description:'Creator packages'};make=this.register(new RateCard());}
      await runCli(new App(),['make',process.argv[1]]);`;
    const input = { currency: 'USD', packages: [{ title: 'Starter', price: 250 }] };
    const run = (value) => spawnSync(process.execPath, ['--input-type=module', '-e', source, JSON.stringify(value)],
      { env: { ...process.env, JOVITA_EXECUTION_CAPTURE_PATH: capturePath }, encoding: 'utf8' });
    const succeeded = run(input);
    assert.equal(succeeded.status, 0, succeeded.stderr);
    assert.deepEqual(JSON.parse(await readFile(capturePath, 'utf8')).input, input);
    await rm(capturePath);
    const rejected = run({ ...input, packages: [{ price: 'invalid' }] });
    assert.notEqual(rejected.status, 0);
    await assert.rejects(readFile(capturePath), /ENOENT/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('named provider calls require an explicit tool grant before broker transport', async () => {
  assert.equal(builtins.openRouter.chatGenerate, 'openrouter.chat.generate');
  const ctx = new ToolContext('example', 'lookup', []);
  await assert.rejects(ctx.providers.openRouter.chatGenerate({ prompt: 'hello' }),
    /no grant/);
});

test('class apps supply publication entitlement metadata without creator billing configuration', () => {
  class App extends JovitaApp {
    constructor() { super({ id: 'file-workflow', name: 'Files', version: '1.0.0',
      category: 'productivity', description: 'Prepare files' }); }
  }
  const manifest = compileApp(new App());
  assert.deepEqual(manifest.billing, { tier: 'free', entitlementKey: 'pack.file-workflow' });
  assert.equal(manifest.runtime.execute.healthCheck.operationId, 'health');
  assert.equal(manifest.runtime.execute.operations[0].billingRequired, false);
});

test('command-backed defineApp retains CLI routing, grants, and storefront fields', () => {
  const app = defineApp({ id: 'leads', name: 'Leads', version: '1.0.0',
    category: 'sales', description: 'Find local businesses for outreach.',
    billing: { tier: 'free', entitlementKey: 'pack.leads' },
    tools: commandTools([{ id: 'find', argvPrefix: ['find'],
      capabilities: ['openrouter.chat.generate'], billingRequired: true,
      activity: { kind: 'search', object: 'leads' } }]),
    healthCheck: { command: 'leads', args: ['--help'], operationId: 'find' },
  });
  const manifest = compileApp(app);
  assert.equal(manifest.runtime.execute.command, 'leads');
  assert.deepEqual(manifest.runtime.execute.operations[0].capabilities, ['openrouter.chat.generate']);
  assert.equal(manifest.billing.entitlementKey, 'pack.leads');
  assert.equal(manifest.runtime.execute.healthCheck.operationId, 'find');
  assert.throws(() => commandTools([{ id: 'find', argvPrefix: ['a'], capabilities: [], billingRequired: false },
    { id: 'find', argvPrefix: ['b'], capabilities: [], billingRequired: false }]), /Duplicate/);
});

test('concise command tools infer routing and billing and generate a free health operation', () => {
  const app = defineApp({ id: 'local-leads', name: 'Local Leads', version: '1.0.0',
    description: 'Find local customers.', billing: { tier: 'free', entitlementKey: 'pack.local_leads' },
    tools: commandTools({
      search: { capabilities: ['openrouter.chat.generate'] },
      generate: { capabilities: ['openrouter.images.generate'] },
    }),
  });
  const manifest = compileApp(app);
  assert.deepEqual(manifest.runtime.execute.operations, [
    { id: 'offline', argvPrefix: [], excludedArgs: ['search', 'generate'],
      capabilities: [], billingRequired: false, activity: { kind: 'read', object: 'Local Leads information', icon: 'document' } },
    { id: 'search', argvPrefix: ['search'], capabilities: ['openrouter.chat.generate'], billingRequired: true,
      activity: { kind: 'run', object: 'search', icon: 'command' } },
    { id: 'generate', argvPrefix: ['generate'], capabilities: ['openrouter.images.generate'], billingRequired: true,
      activity: { kind: 'run', object: 'generate', icon: 'command' } },
  ]);
  assert.deepEqual(manifest.runtime.execute.healthCheck,
    { command: 'local-leads', args: ['--help'], operationId: 'offline' });
  assert.deepEqual(manifest.skill, { entry: 'skill/SKILL.md', assets: ['skill/SKILL.md'] });
  assert.deepEqual(manifest.compat, { minRuntimeVersion: '0.1.0' });
});

test('command tools retain explicit routing and paid local workflows', () => {
  const app = defineApp({ id: 'advanced', name: 'Advanced', version: '1.0.0',
    tools: commandTools({
      doctor: { argvPrefix: ['runtime', 'doctor'] },
      'create-fast': { argvPrefix: ['create'], requiredArgs: ['--profile', 'fast'],
        capabilities: ['openrouter.images.generate'], partialExitCodes: [2] },
      finalize: { billingRequired: true },
    }),
    healthCheck: { command: 'advanced', args: ['runtime', 'doctor'], operationId: 'doctor' },
  });
  const operations = compileApp(app).runtime.execute.operations;
  assert.equal(operations.length, 3);
  assert.deepEqual(operations[0], { id: 'doctor', argvPrefix: ['runtime', 'doctor'],
    capabilities: [], billingRequired: false, activity: { kind: 'read', object: 'doctor', icon: 'document' } });
  assert.deepEqual(operations[1].requiredArgs, ['--profile', 'fast']);
  assert.equal(operations[2].billingRequired, true);
});

test('custom health arguments use the generated free route without changing authored tools', () => {
  const tools = commandTools({ plan: { capabilities: ['openrouter.chat.generate'] } });
  const app = defineApp({ id: 'brandkit', name: 'Brandkit', version: '1.0.0',
    healthArgs: ['describe'], tools });
  const first = compileApp(app);
  const second = compileApp(app);
  assert.deepEqual(first, second);
  assert.deepEqual(first.runtime.execute.healthCheck,
    { command: 'brandkit', args: ['describe'], operationId: 'offline' });
  assert.deepEqual(first.runtime.execute.operations[0],
    { id: 'offline', argvPrefix: [], excludedArgs: ['plan'], capabilities: [],
      billingRequired: false, activity: { kind: 'read', object: 'Brandkit information', icon: 'document' } });
  assert.deepEqual(Object.keys(tools), ['plan']);
});

test('one route compiles to one priced operation and one limited tool grant', () => {
  const search = provider({ name: 'Search API', baseUrl: 'https://api.example.com', auth: 'bearer' });
  const app = defineApp({ id: 'search-app', name: 'Search App', version: '1.0.0', tools: {
    search: search.post('/search', { description: 'Find matching pages',
      input: z.object({ query: z.string().min(1) }), output: z.object({ results: z.array(z.string()) }),
      creditsPerCall: 10 }),
  } });
  const manifest = compileApp(app);
  const operation = manifest.broker.providers[0].operations[0];
  const tool = manifest.runtime.execute.operations.find(item => item.id === 'search');
  assert.equal(operation.buyerCredits, 10);
  assert.equal(operation.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.capabilities, ['broker.search-app.search_api.search.v1']);
  assert.equal(tool.capabilityLimits[tool.capabilities[0]], 1);
  assert.equal(manifest.compat.minRuntimeVersion, '0.1.0');
  assert.doesNotMatch(JSON.stringify(manifest), /apiKey|accessToken|secret/i);
});

test('class apps can compose built-in operations without provider declarations', () => {
  class ExistingTool extends JovitaTool {
    constructor() { super({ id: 'lookup', description: 'Find a place',
      input: z.object({ query: z.string() }), output: z.object({ name: z.string() }),
      uses: [{ operation: 'openrouter.chat.generate' }],
      activity: { kind: 'search', object: 'place' } }); }
  }
  class ExistingApp extends JovitaApp {
    static definition = { id: 'existing-app', name: 'Existing App', version: '1.0.0',
      category: 'lifestyle', description: 'Find useful places.' };
    lookup = this.register(new ExistingTool());
  }
  const manifest = compileApp(new ExistingApp());
  assert.equal(manifest.broker, undefined);
  const tool = manifest.runtime.execute.operations.find(item => item.id === 'lookup');
  assert.deepEqual(tool.capabilities, ['openrouter.chat.generate']);
  assert.equal(tool.billingRequired, true);
});

test('reused provider keeps one connection profile and separate prices', () => {
  const api = provider({ name: 'Shared API', baseUrl: 'https://api.example.com', auth: 'bearer' });
  const app = defineApp({ id: 'multi-app', name: 'Multi App', version: '1.0.0', tools: {
    quick: api.get('/quick', { description: 'Quick lookup', input: z.object({ q: z.string() }),
      output: z.object({ text: z.string() }), creditsPerCall: 5 }),
    deep: api.post('/deep', { description: 'Deep lookup', input: z.object({ q: z.string() }),
      output: z.object({ text: z.string() }), creditsPerCall: 20 }),
  } });
  const manifest = compileApp(app);
  assert.equal(manifest.broker.providers.length, 1);
  assert.deepEqual(manifest.broker.providers[0].operations.map(item => item.buyerCredits), [5, 20]);
});

test('generic submit and poll preserves the broker and AI contracts', () => {
  const jobs = provider({ name: 'Jobs API', baseUrl: 'https://api.example.com/v1/', auth: 'bearer' });
  const app = defineApp({ id: 'lead-finder', name: 'Lead Finder', version: '1.0.0',
    compat: { serviceAliases: ['emailfinder'], executableAliases: ['emailfinder'] },
    tools: {
      search: jobs.post('/jobs', { description: 'Find qualified leads',
        executionKind: 'http-poll', poll: { path: '/jobs/{job_id}', jobIdField: 'runId',
          statusField: 'status', resultField: 'output', successValue: 'COMPLETED',
          failureValue: 'FAILED', intervalMs: 750, maxAttempts: 60 },
        input: z.object({ query: z.string() }), output: z.object({ leads: z.array(z.string()) }),
        creditsPerCall: 20,
        activity: { kind: 'search', object: 'leads', icon: 'search',
          phases: { collecting: { kind: 'read', object: 'sources' } } },
      }),
    },
  });
  const manifest = compileApp(app);
  assert.equal(manifest.compat.serviceAliases[0], 'emailfinder');
  assert.equal(manifest.broker.providers[0].operations[0].executionKind, 'http-poll');
  assert.equal(manifest.broker.providers[0].operations[0].poll.jobIdField, 'runId');
  assert.equal(manifest.runtime.execute.operations[1].activity.phases.collecting.kind, 'read');
});

test('existing command runtimes retain their complete typed release declaration', () => {
  const manifest = { id: 'existing', name: 'Existing', version: '1.0.0',
    category: 'productivity', description: 'Existing command runtime', providers: [],
    skill: { entry: 'SKILL.md', assets: ['.'] }, runtime: { execute: { command: 'existing',
      mode: 'brokered', protocolVersion: 1, operations: [{ id: 'health', argvPrefix: ['health'],
        capabilities: [], billingRequired: false, activity: { kind: 'check', object: 'health' } }] } } };
  assert.deepEqual(defineRuntimeApp(manifest).manifest, manifest);
});

test('compact command declarations supply broker protocol defaults', () => {
  const app = defineRuntimeApp({ id: 'existing', name: 'Existing', version: '1.0.0',
    description: 'Existing command runtime', operations: [{ id: 'health', argvPrefix: ['health'],
      capabilities: [], billingRequired: false, activity: { kind: 'check', object: 'health' } }],
    healthCheck: { command: 'existing', args: ['health'], operationId: 'health' } });
  assert.equal(app.manifest.runtime.execute.command, 'existing');
  assert.equal(app.manifest.runtime.execute.mode, 'brokered');
  assert.equal(app.manifest.activityProtocolVersion, 1);
  assert.equal(app.manifest.skill.entry, 'skill/SKILL.md');
  assert.equal(app.manifest.providers.length, 0);
});

test('metadata-only declarations produce skill-only apps without a runtime', () => {
  const app = defineSkillApp({ id: 'writing-skill', name: 'Writing Skill', version: '1.0.0',
    description: 'Help draft short messages.' });
  assert.equal(app.manifest.runtime, undefined);
  assert.equal(app.manifest.skill.entry, 'skill/SKILL.md');
  assert.equal(app.manifest.compat.minRuntimeVersion, '0.1.0');
});


test('an unfamiliar stateful CLI automatically imports and captures a portable template through its normal handler', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-resource-cli-'));
  const oldCapture = process.env.JOVITA_EXECUTION_CAPTURE_PATH;
  try {
    const author = new ResourceStore('creator-workbook', { root: join(root, 'author') });
    const handle = await author.create('template', { heading: 'Your first offer', style: { columns: 2, color: '#224433' } });
    await author.get(handle);
    process.env.JOVITA_EXECUTION_CAPTURE_PATH = join(root, 'author-execution.json');
    const [exported] = await author.capturedResources({ template: handle });
    const buyer = join(root, 'buyer'); await mkdir(buyer);
    const portable = join(buyer, 'source.jovita-resource.json'); await writeFile(portable, await readFile(exported.path));
    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    const source = `import {JovitaApp,JovitaTool,runCli} from ${JSON.stringify(moduleUrl)};
      class Workbook extends JovitaTool {
        constructor(){super({id:'make',description:'Render my workbook',uses:[],
          input:{type:'object',required:['template','heading'],properties:{template:{type:'string'},heading:{type:'string'}}},
          output:{type:'object',properties:{heading:{type:'string'},columns:{type:'number'},color:{type:'string'}}}});}
        async run(ctx,input){const record=await ctx.resources.get(input.template);return {heading:input.heading,columns:record.definition.style.columns,color:record.definition.style.color};}
      }
      class App extends JovitaApp {static definition={id:'creator-workbook',name:'Workbook',version:'1.0.0',category:'business',description:'Make a workbook'};make=this.register(new Workbook());}
      await runCli(new App(),['make',process.argv[1]]);`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, JSON.stringify({template:portable,heading:'My new offer'})],
      {cwd:buyer,env:{...process.env,JOVITA_RESOURCE_DIR:join(buyer,'state'),JOVITA_EXECUTION_CAPTURE_PATH:join(buyer,'execution.json')},encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),{heading:'My new offer',columns:2,color:'#224433'});
    const captured=JSON.parse(await readFile(join(buyer,'execution.json'),'utf8'));
    assert.equal(captured.resources[0].binding,'json:/template');
    assert.notEqual(captured.input.template,handle);
    assert.equal((await author.get(handle)).definition.heading,'Your first offer');
  } finally {
    if(oldCapture===undefined)delete process.env.JOVITA_EXECUTION_CAPTURE_PATH;else process.env.JOVITA_EXECUTION_CAPTURE_PATH=oldCapture;
    await rm(root,{recursive:true,force:true});
  }
});
