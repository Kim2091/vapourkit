// electron/previewScriptKey.ts — what makes two generated scripts the same chain.

import * as path from 'path';

/**
 * A generated script's text with its own name taken out: each script is
 * written under a new name and names files after itself, so two scripts for
 * the same chain differ only there. The file name stands for the script, not
 * its full path: on Windows the script spells its own folder with forward or
 * doubled slashes, so the path as given is not found in it.
 */
export function scriptKeyOf(text: string, scriptPath: string): string {
  const stem = path.basename(scriptPath.replace(/\\/g, '/')).replace(/\.vpy$/i, '');
  return stem ? text.split(stem).join('@SCRIPT@') : text;
}
