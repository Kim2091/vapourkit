// Handle CLI metadata before loading modules that initialize logs, data, or UI.
import { app } from 'electron';
import * as os from 'os';
import * as path from 'path';

const selfTestArg = process.argv.find(arg => arg === '--self-test' || arg.startsWith('--self-test='));

if (process.argv.includes('--version')) {
  console.log(app.getVersion());
  app.exit(0);
} else if (selfTestArg) {
  // Before anything reads PATHS: the data folder is fixed when constants.ts loads.
  const dataDir = selfTestArg.includes('=')
    ? selfTestArg.slice(selfTestArg.indexOf('=') + 1)
    : path.join(os.tmpdir(), 'vapourkit-self-test');
  process.env.VAPOURKIT_DATA_DIR = path.resolve(dataDir);
  void import('./selfTest').then(({ runSelfTest }) => runSelfTest()).then(code => app.exit(code), error => {
    console.error('[self-test] crashed:', error);
    app.exit(1);
  });
} else {
  void import('./main');
}
