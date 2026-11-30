/**
 * Builds the Linux API 3 bridge (native/vs_api3_bridge) and copies
 * vs_api3_bridge.so and vs_api3_shim.so into include/plugins/api3_bridge/,
 * where packaging picks them up beside the committed Windows DLLs.
 *
 * Needs a C++20 compiler, Meson and Ninja (Debian/Ubuntu: `apt install
 * meson ninja-build g++`; Arch: `pacman -S meson ninja gcc`). The .so files
 * are build output, not committed: they link against the build machine's
 * glibc, so release builds make them on CI's older base image. Without them
 * the app still runs; Linux then removes API 3 plugins instead of bridging
 * them (see removeLinuxApi3Plugins).
 *
 *   npx tsx scripts/buildApi3Bridge.ts
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const repoRoot = path.resolve(__dirname, '..');
const sourceDir = path.join(repoRoot, 'native', 'vs_api3_bridge');
const buildDir = path.join(sourceDir, 'build', 'linux-release');
const outputDir = path.join(repoRoot, 'include', 'plugins', 'api3_bridge');
const outputs = ['vs_api3_bridge.so', 'vs_api3_shim.so'];

if (process.platform !== 'linux') {
  console.log('buildApi3Bridge: the Windows DLLs are committed; nothing to build on this platform.');
  process.exit(0);
}

const run = (command: string, args: string[]) => {
  try {
    execFileSync(command, args, { cwd: sourceDir, stdio: 'inherit' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      console.error(`buildApi3Bridge: ${command} is not installed. Install Meson, Ninja and a C++20 compiler.`);
    }
    process.exit(1);
  }
};

const meson = process.env.MESON || 'meson';
const ninja = process.env.NINJA || 'ninja';

if (fs.existsSync(path.join(buildDir, 'build.ninja'))) {
  run(meson, ['setup', '--reconfigure', buildDir, '--buildtype=release']);
} else {
  run(meson, ['setup', buildDir, '--buildtype=release']);
}
run(ninja, ['-C', buildDir]);

fs.mkdirSync(outputDir, { recursive: true });
for (const name of outputs) {
  const built = path.join(buildDir, name);
  if (!fs.existsSync(built)) {
    console.error(`buildApi3Bridge: the build did not produce ${name}`);
    process.exit(1);
  }
  fs.copyFileSync(built, path.join(outputDir, name));
  console.log(`buildApi3Bridge: ${path.relative(repoRoot, path.join(outputDir, name))}`);
}
