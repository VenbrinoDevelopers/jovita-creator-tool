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
export declare function capabilityContext(): Promise<{ invocation_id?: string; receipt_recovery?: boolean; resource_handoff?: 1 }>;
export declare function recoverCapability<T>(callId: string, originInvocationId: string, capability: string): Promise<T>;
export declare function requirePendingJobReceipt(result: unknown): void;

export type ResourceKind = 'image' | 'audio' | 'video' | 'document';
export interface ResourceReference {
  resource: 'jovita.resource.v1';
  attachmentId: string;
  kind?: ResourceKind;
  mimeType?: string;
  size?: number;
  sha256?: string;
}
export interface ResourceInputOptions {
  kind: ResourceKind;
  delivery?: 'url' | 'multipart' | 'base64' | 'binary';
  maxBytes?: number;
  urlTtlSeconds?: number;
}
export interface ResourceOutputOptions {
  kind: ResourceKind;
  encoding?: 'url' | 'base64';
  mimeType: string;
  maxBytes?: number;
  retentionSeconds?: number;
}
export type ResourceContract =
  | ({ direction: 'input' } & Required<ResourceInputOptions>)
  | ({ direction: 'output' } & Required<ResourceOutputOptions>);
export declare const RESOURCE_PROTOCOL: 'jovita.resource.v1';
export declare function resourceReference(attachmentId: string): ResourceReference;
export declare function isResourceReference(value: unknown): value is ResourceReference;
export declare function resourceInput(options: ResourceInputOptions): Record<string, unknown>;
export declare function resourceOutput(options: ResourceOutputOptions): Record<string, unknown>;
export declare function readResourceContract(schema: unknown): ResourceContract | undefined;
export declare function validateResourceSchema(schema: unknown, direction: 'input' | 'output'): number;
export declare function resourceFromAttachment(path: string, workspace?: string): Promise<ResourceReference>;
export declare function prepareResourceInputs<T>(schema: unknown, input: T, workspace?: string): Promise<T>;
export declare function uploadResource(path: string, options?: { kind?: ResourceKind; mimeType?: string }): Promise<ResourceReference>;
export declare function downloadResource(reference: ResourceReference, path: string): Promise<{ path: string; resource: ResourceReference; mimeType?: string }>;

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
