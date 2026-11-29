import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { BrokerAuthGuard } from '../internal-auth.guard.js';
import { ToolComputeService, type ToolComputeRequest } from './tool-compute.service.js';

@Controller('internal/broker/tools')
@UseGuards(BrokerAuthGuard)
export class ToolComputeController {
  constructor(private readonly compute: ToolComputeService) {}
  @Post('compute')
  execute(@Body() body: ToolComputeRequest) { return this.compute.execute(body); }
  @Post('media')
  media(@Body() body: Parameters<ToolComputeService['follow']>[0]) { return this.compute.follow(body); }
}
