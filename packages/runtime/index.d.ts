export interface CapabilityCallOptions<T> {
  callId?: string;
  attempt?: number;
  timeoutMs?: number;
  /** After an uncertain result, retry the same call ID for this long without submitting another provider request. */
  recoveryTimeoutMs?: number;
  maxResponseBytes?: number;
  onReceived?: (result: T) => void;
}
export declare function stableCallId(scope: string, payload: unknown): string;
export declare function invokeCapability<T>(capability: string, payload: Record<string, unknown>, options?: CapabilityCallOptions<T>): Promise<T>;
export declare function capabilityContext(): Promise<{ invocation_id?: string; receipt_recovery?: boolean }>;
export declare function recoverCapability<T>(callId: string, originInvocationId: string, capability: string): Promise<T>;
export declare function requirePendingJobReceipt(result: unknown): void;

export declare function recordValidatedExecution(input: {toolId: string; version: string; operationId: string; input: unknown; output: unknown; resources?: Array<{path: string; role: string; label: string; binding: string}>}): Promise<void>;
export declare function exportPortableProject(root: string, kind?: 'project'|'template'|'brand'|'editing'): Promise<Buffer>;
export declare function restorePortableProject(bytes: Buffer, destination: string): Promise<{root: string; kind: string; files: string[]}>;

/** Shared local records; the runner automatically captures used records for author review. */
export declare class ResourceStore {
  constructor(appId: string, options?: { root?: string });
  create(kind: 'identity'|'style'|'composition'|'source'|'template'|'project', definition: Record<string, unknown>, projectRoot?: string): Promise<string>;
  get(handle: string): Promise<{kind: string; definition: Record<string, unknown>; root?: string}>;
  restore(path: string, workspace?: string): Promise<string>;
  prepareInput<T>(input: T, workspace?: string): Promise<T>;
  capturedResources(input: unknown): Promise<Array<{path: string; role: string; label: string; binding: string}>>;
}
