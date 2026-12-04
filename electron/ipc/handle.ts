// electron/ipc/handle.ts
//
// Registers the main side of a contract entry (contract.ts): the arguments
// are checked against the entry's schema before the implementation sees
// them, and the implementation's types come from the entry. A failure is
// logged and thrown, so the renderer's promise rejects with its message.

import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { logger } from '../logger';
import { ipcContract, type ContractMethod, type ContractParsedArgs, type ContractResult, type IpcContract, type SyncResult } from './contract';

type AsyncMethod = { [K in ContractMethod]: IpcContract[K] extends { sync: true } ? never : K }[ContractMethod];
type SyncMethod = Exclude<ContractMethod, AsyncMethod>;

function describeIssues(channel: string, error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const issues = error.issues.map(issue => `${issue.path.map(String).join('.') || 'arguments'}: ${issue.message}`).join('; ');
  logger.error(`IPC validation failed for '${channel}': ${issues}`);
  return `Invalid arguments for '${channel}': ${issues}`;
}

/** High-frequency polling/scrubbing channels that would flood main.log on every tick. */
const QUIET_CHANNELS = new Set([
  'read-log-tail',
  'get-gpu-stats',
  'get-video-frame-at',
  'get-audio-waveform',
  'set-discord-rich-presence-activity',
]);

export function handleContract<K extends AsyncMethod>(
  method: K,
  impl: (args: ContractParsedArgs<K>, event: IpcMainInvokeEvent) => Promise<ContractResult<K>> | ContractResult<K>,
): void {
  const { channel, args } = ipcContract[method];
  ipcMain.handle(channel, async (event, ...raw: unknown[]) => {
    const parsed = args.safeParse(raw);
    if (!parsed.success) throw new Error(describeIssues(channel, parsed.error));
    if (!QUIET_CHANNELS.has(channel)) logger.info(`IPC Handler: ${channel}`);
    try {
      return await impl(parsed.data as ContractParsedArgs<K>, event);
    } catch (error) {
      logger.error(`${channel} failed:`, error instanceof Error ? error.message : error);
      throw error;
    }
  });
}

/**
 * The synchronous form, for entries declared with defSync. The renderer is
 * blocked until a value comes back, so every outcome - bad arguments, a
 * throw - is answered with { success: false, error } rather than left hanging.
 */
export function handleContractSync<K extends SyncMethod>(
  method: K,
  impl: (args: ContractParsedArgs<K>) => ContractResult<K>,
): void {
  const { channel, args } = ipcContract[method];
  ipcMain.on(channel, (event, ...raw: unknown[]) => {
    const parsed = args.safeParse(raw);
    if (!parsed.success) {
      event.returnValue = { success: false, error: describeIssues(channel, parsed.error) } satisfies SyncResult;
      return;
    }
    try {
      event.returnValue = impl(parsed.data as ContractParsedArgs<K>);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`${channel} failed:`, message);
      event.returnValue = { success: false, error: message } satisfies SyncResult;
    }
  });
}
