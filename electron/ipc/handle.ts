// electron/ipc/handle.ts
//
// Registers the main side of a contract entry (contract.ts): the arguments
// are checked against the entry's schema before the implementation sees
// them, and the implementation's types come from the entry. A failure is
// logged and thrown, so the renderer's promise rejects with its message.

import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { logger } from '../logger';
import { ipcContract, type ContractMethod, type ContractParsedArgs, type ContractResult } from './contract';

export function handleContract<K extends ContractMethod>(
  method: K,
  impl: (args: ContractParsedArgs<K>, event: IpcMainInvokeEvent) => Promise<ContractResult<K>> | ContractResult<K>,
): void {
  const { channel, args } = ipcContract[method];
  ipcMain.handle(channel, async (event, ...raw: unknown[]) => {
    const parsed = args.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
      logger.error(`IPC validation failed for '${channel}': ${issues}`);
      throw new Error(`Invalid arguments for '${channel}': ${issues}`);
    }
    logger.info(`IPC Handler: ${channel}`);
    try {
      return await impl(parsed.data as ContractParsedArgs<K>, event);
    } catch (error) {
      logger.error(`${channel} failed:`, error instanceof Error ? error.message : error);
      throw error;
    }
  });
}
