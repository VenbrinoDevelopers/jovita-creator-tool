export type RemixValue = null | string | number | boolean | RemixValue[] | { [key: string]: RemixValue };
/** Platform-generated and author-reviewed. Ordinary apps need no Remix declaration. */
export interface RemixRecipeV2 {
  version: 2;
  toolId: string;
  sourceVersion: string;
  request: string;
  expectedOutput: string;
  inputs: RemixInput[];
  stages: RemixStageV2[];
}

export interface RemixInput {
  id: string;
  label: string;
  role?: 'identity' | 'style' | 'composition' | 'source' | 'template' | 'project';
  kind: 'image' | 'video' | 'audio' | 'document';
  required: boolean;
  reusable: boolean;
  /** Durable reviewed Library asset, never a private path or account connection. */
  assetId?: string;
}

export interface RemixStageV2 {
  id: string;
  toolId: string;
  sourceVersion: string;
  operationId: string;
  instructions: string;
  settings: Record<string, string | number | boolean>;
  /** Explicitly reviewed provider content, separate from resource bindings. */
  input?: Record<string, RemixValue>;
  dependsOn: string[];
  /** Input slot IDs or prior-stage output IDs, e.g. image.output.1. */
  bindings: Record<string, string>;
}

export type RemixAttemptState = 'prepared' | 'missing-input' | 'running' | 'pending-job' |
  'partial' | 'failed' | 'cancelled' | 'completed';
