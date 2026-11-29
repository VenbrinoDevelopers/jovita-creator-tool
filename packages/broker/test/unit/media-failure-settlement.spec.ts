import {it,expect,vi} from 'vitest';
import sift from 'sift';
import {MediaJobService} from '../../src/cloud/media/jobs/media-job.service.js';
it('leases a terminal validation failure for settlement, then stops after settlement',async()=>{
 let filter: any;
 const records={updateMany:vi.fn(()=>({exec:async()=>({modifiedCount:0})})),findOneAndUpdate:vi.fn((query:any)=>{filter=query;return{lean:async()=>null};})};
 await new MediaJobService(records as never,{} as never).lease();
 const eligible=sift(filter),base={nextAttemptAt:new Date(0),attempts:1,providerState:'succeeded',assetState:'failed',deliveryState:'failed'};
 expect(eligible({...base,billingState:'measured'})).toBe(true);
 expect(eligible({...base,billingState:'settled'})).toBe(false);
 expect(eligible({...base,assetState:'ready',deliveryState:'pending',billingState:'settled'})).toBe(true);
 expect(eligible({...base,assetState:'ready',deliveryState:'delivered',billingState:'settled'})).toBe(false);
 expect(eligible({...base,providerState:'failed',billingState:'measured'})).toBe(true);
 expect(eligible({...base,providerState:'failed',billingState:'settled'})).toBe(false);
});

it('recovers dead-lettered validation failures only for outstanding settlement',async()=>{
 let filter:any;
 const records={find:vi.fn((query:any)=>{filter=query;return{sort:()=>({limit:()=>({lean:async()=>[]})})};})};
 await new MediaJobService(records as never,{} as never).listRecoverableAssetDeadLetters();
 const eligible=sift(filter),base={providerState:'succeeded',assetState:'failed',providerCostMicros:350000,deadLetteredAt:new Date()};
 expect(eligible({...base,billingState:'measured'})).toBe(true);
 expect(eligible({...base,billingState:'settled'})).toBe(false);
 expect(eligible({...base,billingState:'measured',providerCostMicros:null})).toBe(false);
 expect(eligible({...base,providerState:'queued',billingState:'measured'})).toBe(false);
});
