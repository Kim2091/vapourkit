import { validateFilterTemplate, variablesWithParameters } from './filterValidation';
import * as fs from 'fs-extra';
import * as TOML from '@iarna/toml';
import { logger } from './logger';
import { TemplateManager, FilterTemplate } from './templateManager';
import { handleContract } from './ipc/handle';
import { stripBom } from './textFile';

/**
 * Registers all filter template-related IPC handlers
 */
export function registerTemplateHandlers(templateManager: TemplateManager) {
  handleContract('getFilterTemplates', async () => {
    logger.info('Getting filter templates');
    try {
      const templates = await templateManager.loadTemplates();
      logger.info(`Loaded ${templates.length} template(s)`);
      return templates;
    } catch (error) {
      logger.error('Error getting filter templates:', error);
      throw error;
    }
  });

  handleContract('saveFilterTemplate', async ([template]) => {
    logger.info(`Saving filter template: ${template.name}`);
    try {
      // The contract checks the name and code; saveTemplate validates the rest.
      await templateManager.saveTemplate(template as FilterTemplate);
      return { success: true };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Error saving filter template:', errorMsg);
      return { success: false, error: errorMsg };
    }
  });

  handleContract('deleteFilterTemplate', async ([name]) => {
    logger.info(`Deleting filter template: ${name}`);
    try {
      await templateManager.deleteTemplate(name);
      return { success: true };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Error deleting filter template:', errorMsg);
      return { success: false, error: errorMsg };
    }
  });

  handleContract('importTemplateFile', async ([filePath]) => {
    logger.info(`Importing template file: ${filePath}`);
    try {
      const stats = await fs.stat(filePath);
      if (!stats.isFile() || stats.size > 2 * 1024 * 1024) throw new Error('Choose a .vkfilter text file smaller than 2 MiB.');
      const content = await fs.readFile(filePath, 'utf-8');
      
      // Parse TOML in the main process (Node.js context)
      const template = TOML.parse(stripBom(content)) as unknown as FilterTemplate;
      
      validateFilterTemplate(template);
      const parameters = (template as FilterTemplate & { parameters?: Record<string, string | number | boolean> }).parameters;
      template.variables = variablesWithParameters(template.variables, parameters);
      return { success: true, template, warnings: ['Imported Python filters may need external dependencies. Validate the workflow with a video before rendering. Use Plugins → Partial reinstall for bundled dependencies; external plugins must match your operating system and VapourSynth version.'] };

    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Error importing template file:', errorMsg);
      return { success: false, error: errorMsg };
    }
  });
}
