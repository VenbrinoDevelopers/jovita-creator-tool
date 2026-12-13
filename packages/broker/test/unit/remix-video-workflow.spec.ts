import { MediaProviderRejection,OpenRouterMediaClient } from '../../src/cloud/media/jobs/openrouter-media.client.js';
import { describe,it,expect,vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvedVideoWorkflow,assertLiveVideoWorkflow } from '../../src/cloud/media/jobs/video-workflow.js';
import { MediaJobWorker } from '../../src/cloud/media/jobs/media-job.worker.js';
import { MediaProcessingService,parseProbeDocument } from '../../src/cloud/media/jobs/media-processing.service.js';
const base=()=>({kind:'video',model:'minimax/hailuo-3',operation:'motion-transfer',prompt:'Use the supplied character and performance.',duration:5,count:1,resolution:'2K',source_video_attachment_id:'source',reference_attachment_ids:[{kind:'image',attachment_id:'view-2'},{kind:'image',attachment_id:'view-1'}],video_workflow:{version:1,mode:'motion-transfer',model:'minimax/hailuo-3',resolution:'2K',durationMapping:'explicit',referenceMapping:'input-references',audio:'local-source',preserveAudio:true,source:{attachmentId:'source',durationMs:5000,width:480,height:854,size:1000,hasAudio:true},maxReferences:8,seconds:5,minSeconds:5,maxSeconds:15,maxBytes:1000000,providerSkus:{duration_seconds:0.13,reference_images:0.04}}});
const endpoint={id:'minimax/hailuo-3',supported_durations:[5,6],supported_aspect_ratios:['9:16'],supported_resolutions:['2K'],pricing_skus:{duration_seconds:'0.13',reference_images:'0.04'}};
function worker(){
 const sources={resolve:vi.fn(async(_owner,id,kind)=>({attachmentId:id,size:1000,url:`https://owned.example/${id}`,kind})),downloadTo:vi.fn(async()=>undefined)};
 const instance=new (MediaJobWorker as any)({}, {}, {}, {}, sources, {}, {}, {}, {});
 // Constructor positions are deliberately read from the instance rather than relying on fixture mocks.
 instance.sources=sources;instance.processing={probe:vi.fn(async()=>({durationMs:5000,width:480,height:854,hasAudio:true})),providerCopy:vi.fn(async()=>undefined)};instance.uploads={storeWorkerOutput:vi.fn(async()=>({attachmentId:'upright-copy'}))};
 return {instance,sources};
}
describe('approved Remix payloads',()=>{
 it('requires a frozen workflow and rejects silent limit/reference changes',()=>{
  expect(approvedVideoWorkflow(base())?.mode).toBe('motion-transfer');
  for(const change of [{video_workflow:undefined},{duration:6},{count:2},{source_video_attachment_id:'changed'},{provider:{order:['another']}},{input_references:[{type:'video_url'}]}])expect(()=>approvedVideoWorkflow({...base(),...change})).toThrow();
  const many=base();many.reference_attachment_ids=Array(9).fill({kind:'image',attachment_id:'extra'});expect(()=>approvedVideoWorkflow(many)).toThrow('reference count');
 });
 it('checks exact catalog pricing before submission rather than choosing the cheapest SKU',()=>{
  expect(()=>assertLiveVideoWorkflow(base(),endpoint)).not.toThrow();
  expect(()=>assertLiveVideoWorkflow(base(),{...endpoint,pricing_skus:{duration_seconds:'0.14',reference_images:'0.04'}})).toThrow('pricing changed');
  expect(()=>assertLiveVideoWorkflow(base(),{...endpoint,supported_durations:[10]})).toThrow('duration');
 });
 it('accepts both string and structured object input_modalities from OpenRouter',()=>{
  expect(()=>assertLiveVideoWorkflow(base(),{...endpoint,input_modalities:['text','image','video']})).not.toThrow();
  expect(()=>assertLiveVideoWorkflow(base(),{...endpoint,input_modalities:[{type:'text'},{type:'image',supported_inputs:{role:{type:'enum',values:['first_frame','last_frame']}}},{type:'video'},{type:'audio'}]})).not.toThrow();
  expect(()=>assertLiveVideoWorkflow(base(),{...endpoint,input_modalities:[{type:'text'},{type:'image'}]})).toThrow('supplied references');
  expect(()=>assertLiveVideoWorkflow(base(),{...endpoint,input_modalities:[{type:'text'},{type:'video'}]})).toThrow('supplied references');
 });
 it('materializes all eight ordered reference images without dropping any',async()=>{
  const {instance,sources}=worker(),request=base();request.reference_attachment_ids=Array.from({length:8},(_,i)=>({kind:'image',attachment_id:`view-${8-i}`}));
  const result=await instance.materializeVideoRequest({ownerId:'owner'},request);
  expect(result.input_references.map((r:any)=>(r.video_url??r.image_url).url)).toEqual(['source',...request.reference_attachment_ids.map(r=>r.attachment_id)].map(id=>`https://owned.example/${id}`));
  expect(sources.resolve.mock.calls.every(c=>c[0]==='owner')).toBe(true);
  for(const field of ['video_workflow','source_video_attachment_id','reference_attachment_ids','audio_mode'])expect(result[field]).toBeUndefined();
 });
 it('refuses a source that differs from the approved probe before calling the provider',async()=>{
  const {instance}=worker();instance.processing.probe=async()=>({durationMs:5001,width:480,height:854,hasAudio:true});
  await expect(instance.materializeVideoRequest({ownerId:'owner'},base())).rejects.toThrow('changed after its quote');
 });
 it('does not send unsupported duration/resolution fields to source-preserving editors',async()=>{
  const {instance}=worker(),request:any=base();Object.assign(request,{model:'black-forest-labs/flux-video-edit',operation:'object-swap',resolution:'source'});delete request.reference_attachment_ids;
  Object.assign(request.video_workflow,{model:request.model,mode:request.operation,resolution:'source',durationMapping:'source',referenceMapping:'none',maxReferences:0});
  const result=await instance.materializeVideoRequest({ownerId:'owner'},request);expect(result.duration).toBeUndefined();expect(result.resolution).toBeUndefined();expect(result.input_references).toHaveLength(1);
 });
});
describe('clips of any length and shape',()=>{
 const timed=(durationMs:number,seconds:number)=>{const request:any=base();request.duration=seconds;request.video_workflow.seconds=seconds;request.video_workflow.source.durationMs=durationMs;return request;};
 it('accepts the whole seconds that cover the clip and nothing else',()=>{
  for(const [ms,seconds] of [[5000,5],[5042,5],[5101,6],[9430,10],[14708,15],[15040,15]])expect(approvedVideoWorkflow(timed(ms!,seconds!))?.seconds,`${ms}`).toBe(seconds);
  for(const [ms,seconds] of [[9430,9],[9430,11],[5000,6],[15200,16],[4000,4]])expect(()=>approvedVideoWorkflow(timed(ms!,seconds!)),`${ms}/${seconds}`).toThrow('source limits');
  const changed=timed(9430,10);changed.duration=9;expect(()=>approvedVideoWorkflow(changed)).toThrow('source limits');
 });
 it('asks a provider to follow the clip only when it says it can',async()=>{
  const {instance}=worker();instance.processing.probe=async()=>({durationMs:5000,width:480,height:854,hasAudio:true});
  const request:any=base();request.video_workflow.durationMapping='follow';request.video_workflow.aspectMapping='follow';
  const sent=await instance.materializeVideoRequest({ownerId:'owner'},request);expect(sent.duration).toBe(-1);expect(sent.aspect_ratio).toBeUndefined();
  expect(()=>assertLiveVideoWorkflow(request,endpoint)).toThrow('follows the length');
  expect(()=>assertLiveVideoWorkflow(request,{...endpoint,supported_durations:[-1,5]})).not.toThrow();
 });
 it('asks for no soundtrack, because the clip keeps its own sound',async()=>{
  const {instance}=worker();const sent=await instance.materializeVideoRequest({ownerId:'owner',jobId:'media_1'},base());
  expect(sent.generate_audio).toBe(false);expect(sent.audio_mode).toBeUndefined();
 });
 it('sends the upright copy, stored once per job, and never the sideways clip',async()=>{
  const {instance,sources}=worker();instance.processing.providerCopy=vi.fn(async()=>({path:'/tmp/clip.mp4',fileName:'clip.mp4',mimeType:'video/mp4',kind:'video',size:10,sha256:'a'.repeat(64)}));
  const sent=await instance.materializeVideoRequest({ownerId:'owner',jobId:'media_1'},base());
  expect(sent.input_references[0].video_url.url).toBe('https://owned.example/upright-copy');
  expect(instance.uploads.storeWorkerOutput).toHaveBeenCalledWith('owner',expect.objectContaining({sourceKey:'media_1:remix-source',kind:'video'}));
  expect(sources.resolve).toHaveBeenLastCalledWith('owner','view-1','image');
 });
 it('refuses a shape the provider does not offer before paying',()=>{
  expect(()=>assertLiveVideoWorkflow({...base(),aspect_ratio:'9:16'},endpoint)).not.toThrow();
  expect(()=>assertLiveVideoWorkflow({...base(),aspect_ratio:'9:21'},endpoint)).toThrow('shape');
 });
 it('lets only an approved Happy Wan edit or relight ask the provider to edit the clip',()=>{
  const edit=(mode:string,changes:Record<string,unknown>={})=>{const request:any=base();request.model='alibaba/happywan';request.resolution='480p';request.operation=mode;request.task='edit';
   Object.assign(request.video_workflow,{mode,model:'alibaba/happywan',resolution:'480p',providerSkus:{duration_seconds_480p:0.05,input_video_seconds_480p:0.05}});
   if(mode==='relight')delete request.reference_attachment_ids;Object.assign(request,changes);return request;};
  expect(approvedVideoWorkflow(edit('object-swap'))?.mode).toBe('object-swap');
  expect(approvedVideoWorkflow(edit('relight'))?.mode).toBe('relight');
  expect(()=>approvedVideoWorkflow(edit('motion-transfer'))).toThrow('approved edit');
  expect(()=>approvedVideoWorkflow(edit('object-swap',{task:'extend'}))).toThrow('approved edit');
  const follow=edit('object-swap');follow.video_workflow.durationMapping='follow';expect(()=>approvedVideoWorkflow(follow)).toThrow('approved edit');
  const other:any=base();other.task='edit';expect(()=>approvedVideoWorkflow(other)).toThrow('approved edit');
  expect(approvedVideoWorkflow(base())?.mode).toBe('motion-transfer');
 });
 it('keeps a relight free of pictures and approved only',()=>{
  const request:any=base();request.operation='relight';request.video_workflow.mode='relight';
  expect(()=>approvedVideoWorkflow(request)).toThrow('reference count');
  delete request.reference_attachment_ids;expect(approvedVideoWorkflow(request)?.mode).toBe('relight');
  expect(()=>approvedVideoWorkflow({operation:'relight'})).toThrow('approved workflow');
 });
 it('keeps a restyle free of pictures',()=>{
  const request:any=base();request.operation='restyle';request.video_workflow.mode='restyle';
  expect(()=>approvedVideoWorkflow(request)).toThrow('reference count');
  delete request.reference_attachment_ids;expect(approvedVideoWorkflow(request)?.mode).toBe('restyle');
  expect(()=>approvedVideoWorkflow({operation:'restyle'})).toThrow('approved workflow');
 });
 it('accepts a clip measured before rotation was read, and still refuses another clip',async()=>{
  const {instance}=worker();instance.processing.probe=async()=>({durationMs:5000,width:854,height:480,hasAudio:true});
  await expect(instance.materializeVideoRequest({ownerId:'owner'},base())).resolves.toBeTruthy();
  instance.processing.probe=async()=>({durationMs:5000,width:854,height:481,hasAudio:true});
  await expect(instance.materializeVideoRequest({ownerId:'owner'},base())).rejects.toThrow('changed after its quote');
 });
});
describe('phone clips and results with actual media',()=>{
 const run=promisify(execFile),ff=(...args:string[])=>run('ffmpeg',['-nostdin','-y','-loglevel','error',...args]);
 const processing=new MediaProcessingService();
 const inDirectory=async(work:(directory:string)=>Promise<void>)=>{const directory=await mkdtemp(join(tmpdir(),'jovita-remix-test-'));try{await work(directory);}finally{await rm(directory,{recursive:true,force:true});}};
 it('sends an upright MP4 made from a sideways or unusual clip, and leaves a good one alone',()=>inDirectory(async directory=>{
  const plain=join(directory,'plain.mp4'),turned=join(directory,'turned.mov'),webm=join(directory,'clip.mkv');
  await ff('-f','lavfi','-i','testsrc=s=320x180:r=24:d=2','-f','lavfi','-i','sine=frequency=440:duration=2','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',plain);
  await ff('-display_rotation:v:0','90','-i',plain,'-c','copy',turned);
  await ff('-i',plain,'-c:v','mpeg4','-c:a','aac',webm);
  expect(await processing.providerCopy(plain,await processing.probe(plain,'video'),directory)).toBeUndefined();
  // Asked for three seconds, the two-second clip is held on its last frame; the clip itself is not slowed down.
  const held=await processing.providerCopy(plain,await processing.probe(plain,'video'),directory,3);
  const longer=await processing.probe(held!.path,'video');expect(Math.abs(longer.durationMs-3000)).toBeLessThanOrEqual(60);expect(longer.hasAudio).toBe(true);
  expect(await processing.providerCopy(plain,await processing.probe(plain,'video'),directory,2)).toBeUndefined();
  const before=await processing.probe(turned,'video');expect(before).toMatchObject({width:180,height:320,rotated:true});
  for(const path of [turned,webm]){
   const copy=await processing.providerCopy(path,await processing.probe(path,'video'),directory);
   const after=await processing.probe(copy!.path,'video');
   expect(after).toMatchObject({container:'mp4',videoCodec:'h264',hasAudio:true,...(path===turned?{width:180,height:320}:{width:320,height:180})});
   expect(after.rotated).toBeUndefined();expect(copy!.mimeType).toBe('video/mp4');expect(Math.abs(after.durationMs-2000)).toBeLessThanOrEqual(120);
  }
 }),30000);
 it('cuts only the extra end of a result and keeps the whole clip with its sound',()=>inDirectory(async directory=>{
  const source=join(directory,'source.mp4');
  await ff('-f','lavfi','-i','testsrc=s=160x160:r=24:d=3.4','-f','lavfi','-i','sine=frequency=440:duration=3.4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',source);
  const length=(await processing.probe(source,'video')).durationMs;
  const result=async(seconds:number,...extra:string[])=>{const path=join(directory,`r${seconds}${extra.length}.mp4`);await ff('-f','lavfi','-i',`testsrc=s=160x160:r=24:d=${seconds}`,'-c:v','libx264','-pix_fmt','yuv420p',...extra,path);return path;};
  const exact=await result(3.4);expect(await processing.fitToLength(exact,length,directory)).toBe(exact);
  for(const longer of [await result(4),await result(4.5),await result(4,'-g','250','-bf','3')]){
   const fitted=await processing.fitToLength(longer,length,directory);
   const probe=await processing.probe(fitted!,'video');expect(Math.abs((probe.videoEndMs??probe.durationMs)-length)).toBeLessThanOrEqual(200);
   const sound=await processing.preserveSourceAudio(fitted!,source,directory),muxed=await processing.probe(sound.path,'video');
   expect(muxed.hasAudio).toBe(true);expect(Math.abs(muxed.durationMs-length)).toBeLessThanOrEqual(200);
  }
  expect(await processing.fitToLength(await result(3),length,directory)).toBeUndefined();
  expect(await processing.fitToLength(await result(6),length,directory)).toBeUndefined();
 }),40000);
 it('keeps a result that ends a little early at its own length, with the clip sound cut to match',()=>inDirectory(async directory=>{
  // A 15 s clip came back as 14 s from Seedance 2.5 Flash; that paid run is kept, not refunded.
  const source=join(directory,'source.mp4');
  await ff('-f','lavfi','-i','testsrc=s=160x160:r=24:d=15','-f','lavfi','-i','sine=frequency=440:duration=15','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',source);
  const length=(await processing.probe(source,'video')).durationMs;
  const result=async(seconds:number)=>{const path=join(directory,`s${seconds}.mp4`);await ff('-f','lavfi','-i',`testsrc=s=160x160:r=24:d=${seconds}`,'-c:v','libx264','-pix_fmt','yuv420p',path);return path;};
  const short=await result(14);
  expect(await processing.fitToLength(short,length,directory)).toBeUndefined();
  const kept=await processing.shortResultLength(short,length);
  expect(Math.abs(kept!-14000)).toBeLessThanOrEqual(100);
  const sound=await processing.preserveSourceAudio(short,source,directory,kept),muxed=await processing.probe(sound.path,'video');
  expect(muxed.hasAudio).toBe(true);expect(Math.abs(muxed.durationMs-kept!)).toBeLessThanOrEqual(200);
  // More than 1.25 s missing, or more than a tenth of a short clip, is still refused.
  expect(await processing.shortResultLength(await result(13.5),length)).toBeUndefined();
  expect(await processing.shortResultLength(await result(4.3),5000)).toBeUndefined();
 }),60000);
});
describe('a run the provider failed without a cost',()=>{
 const failed={provider:'openrouter',providerState:'failed',providerCostMicros:null},evidence={status:'failed',generation_id:'gen-vid-1'};
 const setup=(lookup:()=>Promise<number|null>)=>{const {instance}=worker();instance.jobCredentials=async()=>({apiKey:'key'});instance.jobs={measure:vi.fn(async(job,micros)=>({...job,providerCostMicros:micros}))};
  return {instance,spy:vi.spyOn(OpenRouterMediaClient.prototype,'generationCost').mockImplementation(lookup)};};
 it('counts a failed run without a billing record as free only after two minutes',async()=>{
  const {instance,spy}=setup(async()=>{throw new MediaProviderRejection(404);});vi.useFakeTimers();
  try{expect(await instance.measureFailedVideo(failed,evidence)).toBe(failed);
   vi.advanceTimersByTime(119_000);expect(await instance.measureFailedVideo(failed,evidence)).toBe(failed);
   vi.advanceTimersByTime(2_000);expect((await instance.measureFailedVideo(failed,evidence)).providerCostMicros).toBe(0);
   vi.advanceTimersByTime(200_000);const cancelled={...failed,providerState:'cancelled'};expect(await instance.measureFailedVideo(cancelled,evidence)).toBe(cancelled);
  }finally{vi.useRealTimers();spy.mockRestore();}
 });
 it('takes the recorded cost, and guesses nothing without one',async()=>{
  let {instance,spy}=setup(async()=>0);
  expect((await instance.measureFailedVideo(failed,evidence)).providerCostMicros).toBe(0);expect(spy).toHaveBeenCalledWith('gen-vid-1');spy.mockRestore();
  ({instance,spy}=setup(async()=>null));expect(await instance.measureFailedVideo(failed,evidence)).toBe(failed);spy.mockRestore();
  ({instance,spy}=setup(async()=>{throw new Error('not found');}));expect(await instance.measureFailedVideo(failed,evidence)).toBe(failed);expect(instance.jobs.measure).not.toHaveBeenCalled();
  spy.mockClear();await instance.measureFailedVideo(failed,{status:'failed'});await instance.measureFailedVideo({...failed,providerCostMicros:5},evidence);expect(spy).not.toHaveBeenCalled();spy.mockRestore();
 });
});
describe('source audio preservation with actual media',()=>{
 it('retains audio and the complete timing, strips generated audio for a silent source, and refuses mismatched timing',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'jovita-remix-test-'));
  const run=promisify(execFile),processing=new MediaProcessingService();
  try {
   const source=join(directory,'source.mp4'),result=join(directory,'result.mp4'),long=join(directory,'long.mp4');
   await run('ffmpeg',['-nostdin','-y','-loglevel','error','-f','lavfi','-i','color=c=blue:s=160x160:r=24:d=2','-f','lavfi','-i','sine=frequency=440:duration=2','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',source]);
   await run('ffmpeg',['-nostdin','-y','-loglevel','error','-f','lavfi','-i','color=c=red:s=160x160:r=24:d=2','-c:v','libx264','-pix_fmt','yuv420p',result]);
   await run('ffmpeg',['-nostdin','-y','-loglevel','error','-f','lavfi','-i','color=c=red:s=160x160:r=24:d=3','-c:v','libx264','-pix_fmt','yuv420p',long]);
   const muxed=await processing.preserveSourceAudio(result,source,directory),probe=await processing.probe(muxed.path,'video');expect(probe.hasAudio).toBe(true);expect(Math.abs(probe.durationMs-2000)).toBeLessThanOrEqual(50);
   await expect(processing.preserveSourceAudio(long,source,directory)).rejects.toThrow('without trimming');
   const padded=join(directory,'generated-audio-tail.mp4');
   await run('ffmpeg',['-nostdin','-y','-loglevel','error','-f','lavfi','-i','color=c=red:s=160x160:r=24:d=2','-f','lavfi','-i','sine=frequency=880:duration=2.5','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',padded]);
   const paddedProbe=await processing.probe(padded,'video');expect(paddedProbe.durationMs).toBeGreaterThan(2200);expect(paddedProbe.videoDurationMs).toBe(2000);
   const recovered=await processing.preserveSourceAudio(padded,source,directory);
   expect((await processing.probe(recovered.path,'video')).durationMs).toBeLessThanOrEqual(2050);

   const silent=await processing.preserveSourceAudio(muxed.path,result,directory);expect((await processing.probe(silent.path,'video')).hasAudio).toBe(false);
  } finally {await rm(directory,{recursive:true,force:true});}
 },15000);
});

it('measures the visual timeline including a nonzero first-frame timestamp',()=>{
 const parsed=parseProbeDocument({format:{duration:'5.258',format_name:'mp4'},streams:[{codec_type:'video',width:832,height:480,duration:'4.96',start_time:'0.04'},{codec_type:'audio',duration:'5.258'}]},'video');
 expect(parsed.durationMs).toBe(5258);expect(parsed.videoDurationMs).toBe(4960);expect(parsed.videoEndMs).toBe(5000);
});
