import { Injectable } from '@nestjs/common';
import { CloudCallbackClient } from '../cloud-callback.client.js';

@Injectable()
export class MiniappInvocationService {
  constructor(private readonly callback: CloudCallbackClient) {}
  completeToolMedia(input: unknown): Promise<unknown> {
    return this.callback.post('/internal/jovita/tool-media-completed', input);
  }
  settleDeferredCall(input: unknown): Promise<unknown> {
    return this.callback.post('/internal/jovita/settle-deferred', input);
  }
}
