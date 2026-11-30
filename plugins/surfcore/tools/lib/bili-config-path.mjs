import os from 'node:os';
import path from 'node:path';

export function biliConfigPath(dshHome = process.env.DSH_HOME || path.join(process.env.USERPROFILE || os.homedir(), '.dsh')) {
  return process.env.SURFCORE_BILI_CONFIG || path.join(dshHome, 'surfcore', 'bili.config.json');
}
