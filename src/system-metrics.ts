import { statfs } from "node:fs/promises";
import os from "node:os";

export interface CpuMetrics {
  usagePercent: number;
  cores: number;
}

export interface MemoryMetrics {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usagePercent: number;
}

export interface DiskMetrics {
  path: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usagePercent: number;
}

export interface LoadMetrics {
  one: number;
  five: number;
  fifteen: number;
}

export interface SystemMetrics {
  sampledAt: string;
  hostname: string;
  platform: string;
  arch: string;
  uptimeSeconds: number;
  cpu: CpuMetrics;
  memory: MemoryMetrics;
  disk: DiskMetrics | null;
  load: LoadMetrics;
}

export interface SystemMetricsOptions {
  diskRoot: string;
  cpuSampleMs?: number;
  now?: () => Date;
  cacheTtlMs?: number;
}

interface CpuSnapshot {
  idle: number;
  total: number;
}

interface CachedMetrics {
  value: SystemMetrics;
  expiresAt: number;
}

export class SystemMetricsService {
  private readonly diskRoot: string;
  private readonly cpuSampleMs: number;
  private readonly now: () => Date;
  private readonly cacheTtlMs: number;
  private cached?: CachedMetrics;
  private inflight?: Promise<SystemMetrics>;

  constructor(options: SystemMetricsOptions) {
    this.diskRoot = options.diskRoot;
    this.cpuSampleMs = options.cpuSampleMs ?? 120;
    this.now = options.now ?? (() => new Date());
    this.cacheTtlMs = options.cacheTtlMs ?? 2000;
  }

  async get(): Promise<SystemMetrics> {
    if (this.cacheTtlMs > 0 && this.cached && this.now().getTime() < this.cached.expiresAt) {
      return this.cached.value;
    }
    if (this.inflight) return this.inflight;

    const task = this.sample()
      .then((value) => {
        if (this.cacheTtlMs > 0) {
          this.cached = { value, expiresAt: this.now().getTime() + this.cacheTtlMs };
        }
        return value;
      })
      .finally(() => {
        if (this.inflight === task) this.inflight = undefined;
      });
    this.inflight = task;
    return task;
  }

  private async sample(): Promise<SystemMetrics> {
    const [cpu, disk] = await Promise.all([this.sampleCpu(), this.readDisk()]);
    const memory = this.readMemory();

    return {
      sampledAt: this.now().toISOString(),
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      uptimeSeconds: Math.round(os.uptime()),
      cpu,
      memory,
      disk,
      load: {
        one: round(os.loadavg()[0] ?? 0),
        five: round(os.loadavg()[1] ?? 0),
        fifteen: round(os.loadavg()[2] ?? 0),
      },
    };
  }

  private async sampleCpu(): Promise<CpuMetrics> {
    const before = snapshotCpu();
    await delay(this.cpuSampleMs);
    const after = snapshotCpu();
    const total = after.total - before.total;
    const idle = after.idle - before.idle;
    return {
      usagePercent: total > 0 ? round(Math.max(0, 1 - idle / total) * 100) : 0,
      cores: os.cpus().length,
    };
  }

  private readMemory(): MemoryMetrics {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      totalBytes,
      usedBytes,
      freeBytes,
      usagePercent: totalBytes > 0 ? round((usedBytes / totalBytes) * 100) : 0,
    };
  }

  private async readDisk(): Promise<DiskMetrics | null> {
    try {
      const stats = await statfs(this.diskRoot, { bigint: true });
      const totalBytes = Number(stats.blocks * stats.bsize);
      const availableBytes = Number(stats.bavail * stats.bsize);
      const usedBytes = Number((stats.blocks - stats.bfree) * stats.bsize);
      return {
        path: this.diskRoot,
        totalBytes,
        usedBytes,
        availableBytes,
        usagePercent: totalBytes > 0 ? round((usedBytes / totalBytes) * 100) : 0,
      };
    } catch {
      return null;
    }
  }
}

function snapshotCpu(): CpuSnapshot {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
