import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { BrokerAuthGuard } from './internal-auth.guard.js';
import { UploadsService } from './cloud/media/uploads/uploads.service.js';

/** The private server supplies the authenticated owner, never an external provider. */
@Controller('internal/broker/resources')
@UseGuards(BrokerAuthGuard)
export class BrokerResourceController {
  constructor(private readonly uploads: UploadsService) {}

  @Post('access')
  access(@Body() body: { ownerId: string; attachmentId: string; ttlSeconds?: number }) {
    return this.uploads.resolveProviderResource(body.ownerId, body.attachmentId, body.ttlSeconds ?? 3600);
  }

  @Post('uploads/complete')
  complete(@Body() body: { ownerId: string; batchId: string; uploadIds: string[] }) {
    return this.uploads.completeProviderResourceUploads(body.ownerId, body.batchId, body.uploadIds);
  }
}
