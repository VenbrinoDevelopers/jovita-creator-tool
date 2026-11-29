import { Schema } from 'mongoose';

export interface ToolComputeRecord {
  environment: string;
  ownerId: string;
  jobId: string;
  callId: string;
  requestHash: string;
  state: 'dispatching' | 'processing' | 'done' | 'failed' | 'unknown';
  resultEncrypted?: string;
  providerResultEncrypted?: string;
}
export const TOOL_COMPUTE_MODEL = 'ToolComputeCall';
export const ToolComputeSchema = new Schema<ToolComputeRecord>({
  environment: { type: String, required: true }, ownerId: { type: String, required: true },
  jobId: { type: String, required: true }, callId: { type: String, required: true },
  requestHash: { type: String, required: true }, state: { type: String, required: true },
  resultEncrypted: { type: String, select: false },
  providerResultEncrypted: { type: String, select: false },
}, { collection: 'tool_compute_calls', timestamps: true });
ToolComputeSchema.index({ environment: 1, jobId: 1, callId: 1 }, { unique: true });
