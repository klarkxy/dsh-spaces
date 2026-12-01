import { gte, rcompare } from 'semver';
import { isExactRuntimeVersion, SPACES_MIN_DSH_VERSION } from '../../../shared/runtime';
import type { SpaceBase, SpaceBaseVersions } from '../../../shared/space-base';
import { spawnBoundCli, type BoundCliRunner } from '../products/spaces-service';
import type { RuntimeStore } from '../runtime/runtime-store';
import type { BoundCli, WorkbenchSupervisorOptions } from './types';
import { WorkbenchPublicError } from './errors';
import { diagnosticStep } from '../diagnostics/operation-log';
import type { DiagnosticLogger } from '../diagnostics/rotating-log';

export interface BaseCreationHost {
  diagnosticLog: DiagnosticLogger;
  home: string;
  nodeExe: string;
  options: WorkbenchSupervisorOptions;
  cli(): BoundCli | null;
  runtimes(): RuntimeStore | undefined;
}

export class SpaceBaseCreation {
  constructor(private readonly host: BaseCreationHost) {}

  async versions(base: SpaceBase): Promise<SpaceBaseVersions> {
    if (base === 'browser') throw new WorkbenchPublicError('workbench/unsupported');
    const store = this.host.runtimes();
    if (!store) throw new WorkbenchPublicError('workbench/unavailable');
    const catalog = await store.catalog();
    const hostVersion = this.host.cli()?.version;
    const versions = [...new Set([...catalog.versions.map(row => row.version), ...(hostVersion ? [hostVersion] : [])])]
      .filter(version => gte(version, SPACES_MIN_DSH_VERSION)).sort(rcompare);
    const preferred = hostVersion && versions.includes(hostVersion) ? hostVersion : versions[0] ?? null;
    return { base, versions, preferred };
  }

  async prepare(base: SpaceBase, requested?: string, onInstall?: (version: string) => void) {
    return diagnosticStep(this.host.diagnosticLog, 'base.prepare', { base, requestedVersion: requested ?? 'host-default' }, async () => {
    const cli = this.host.cli();
    if (!cli) throw new WorkbenchPublicError('workbench/incompatible');
    if (base === 'browser') throw new WorkbenchPublicError('workbench/unsupported');
    const baseVersion = requested ?? cli.version;
    if (!isExactRuntimeVersion(baseVersion)) {
      throw new WorkbenchPublicError('workbench/invalid-input', 'The selected base version is unavailable.');
    }
    const runtimeVersion = baseVersion;
    if (!gte(runtimeVersion, SPACES_MIN_DSH_VERSION)) throw new WorkbenchPublicError('workbench/incompatible');
    let bin = this.host.runtimes()?.installedBin(runtimeVersion);
    if (!bin) {
      const store = this.host.runtimes();
      if (!store) throw new WorkbenchPublicError('workbench/unavailable');
      onInstall?.(runtimeVersion);
      bin = (await store.install(runtimeVersion)).bin;
    }
    const runCli: BoundCliRunner = args => this.host.options.runCli ? this.host.options.runCli(args) : diagnosticStep(this.host.diagnosticLog, 'base.cli', { command: cliCommand(args) }, () => spawnBoundCli(
      this.host.nodeExe, bin!, this.host.home, { ...process.env, DSH_HOME: this.host.home }, args));
    return {
      base, baseVersion, runtimeVersion, runCli,
      initialize: undefined,
    };
    });
  }
}

function cliCommand(args: readonly string[]): string {
  return args.filter(arg => !/token|key|secret|password|credential|cookie/i.test(arg)).map(arg => arg.startsWith('--') ? arg : '[arg]').join(' ').slice(0, 500);
}
