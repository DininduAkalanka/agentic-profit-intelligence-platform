import { Inject, Injectable, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { TENANCY, type TenantAccess } from '../tenancy/access.js';
import { SOURCES } from '../sources/token.js';
import type { SourceStore } from '../sources/store.js';
import { ScanLoop, type ScanSettings } from './scanner.js';

export const SCANS = Symbol('SCANS');

// Runs the scan loop while the API is up, when both a file store and a scanner are configured.
@Injectable()
export class ScanService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private loop: ScanLoop | null = null;

  constructor(@Inject(TENANCY) private readonly access: TenantAccess, @Inject(SOURCES) private readonly sources: { store: SourceStore | null },
    @Inject(SCANS) private readonly settings: { scan: ScanSettings | null }) {}

  onApplicationBootstrap() {
    if (!this.sources.store || !this.settings.scan) return;
    this.loop = new ScanLoop(this.access, this.sources.store, this.settings.scan);
    this.loop.start();
  }

  async beforeApplicationShutdown() {
    await this.loop?.stop();
  }
}
