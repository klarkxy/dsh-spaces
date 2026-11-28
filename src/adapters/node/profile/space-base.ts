import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SpaceBase } from '../../../shared/space-base';

/** Read the profile's explicit product identity, never infer it from installed plugins. */
export function profileBase(home: string, name: string): SpaceBase {
  const path = join(home, 'profiles', name, 'package.json');
  if (!existsSync(path)) return 'web';
  const pkg = JSON.parse(readFileSync(path, 'utf8'));
  const base = pkg.dsh?.profile?.spacesBase;
  if (base === undefined || base === 'web') return 'web';
  if (base === 'browser') return base;
  throw new Error('Invalid space base in profile manifest.');
}
