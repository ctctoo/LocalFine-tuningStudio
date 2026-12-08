import os from 'node:os';
import type { OsInfo, ProbeItem } from '@ft/protocol';
import { evidenceOf, powershellJson } from '../util/ps.js';

interface PsOs {
  caption: string;
  version: string;
  build: string;
  arch: string;
  totalMem: number;
  freeMem: number;
  cpu: string;
  cores: number;
  isAdmin: boolean;
}

const OS_SCRIPT = `
$os = Get-CimInstance Win32_OperatingSystem;
$cs = Get-CimInstance Win32_ComputerSystem;
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1;
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);
[ordered]@{
  caption = $os.Caption;
  version = $os.Version;
  build   = $os.BuildNumber;
  arch    = $os.OSArchitecture;
  totalMem = [int64]$cs.TotalPhysicalMemory;
  freeMem = [int64]$os.FreePhysicalMemory * 1024;
  cpu     = $cpu.Name;
  cores   = [int]$cpu.NumberOfCores;
  isAdmin = $admin
}`;

export async function probeOs(): Promise<ProbeItem<OsInfo>> {
  const started = Date.now();
  if (os.platform() !== 'win32') {
    return {
      status: 'inaccessible',
      detail: `当前宿主不是 Windows（${os.platform()}），Windows Provider 不可用`,
    };
  }
  const { result, data } = await powershellJson<PsOs>(OS_SCRIPT);
  if (!data) {
    return {
      status: 'probe_failed',
      detail: `系统信息读取失败: ${result.stderr.trim().split('\n')[0] ?? 'no output'}`,
      evidence: evidenceOf(result),
    };
  }
  const info: OsInfo = {
    platform: 'windows-native',
    caption: data.caption,
    version: data.version,
    build: data.build,
    arch: data.arch,
    hostname: os.hostname(),
    totalMemoryBytes: data.totalMem,
    freeMemoryBytes: data.freeMem,
    cpuModel: data.cpu.trim(),
    cpuCores: data.cores,
    isAdmin: Boolean(data.isAdmin),
  };
  const warnings: string[] = [];
  const buildNum = Number.parseInt(data.build, 10);
  if (Number.isFinite(buildNum) && buildNum < 22000) {
    warnings.push('系统版本低于 Windows 11（build 22000），WebView2 与长路径支持可能受影响');
  }
  return {
    status: 'installed',
    version: data.version,
    value: info,
    evidence: { ...evidenceOf(result), durationMs: Date.now() - started },
    ...(warnings.length ? { warnings } : {}),
  };
}
