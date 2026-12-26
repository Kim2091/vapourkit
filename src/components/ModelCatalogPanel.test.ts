import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installMessage, ModelInstallConsent } from './ModelCatalogPanel';
import { componentEntrySchema } from '../../electron/componentCatalog';
describe('per-install model consent', () => {
  it('shows model, creator, source, linked licence, size and full hashes without initiating an install', () => {
    const entry = componentEntrySchema.parse({ id:'test-model',version:'1',name:'Test Model',author:'Test Creator',source:'https://github.com/test/model',license:'CC BY-NC-SA 4.0',licenseUrl:'https://creativecommons.org/licenses/by-nc-sa/4.0/',kind:'model',platforms:['win32'],vendors:['nvidia'],channel:'experimental',notes:'Testing',files:[{path:'model.onnx',url:'https://raw.githubusercontent.com/test/model/pin/model.onnx',sha256:'a'.repeat(64),bytes:12345}],model:{file:'model.onnx',adapter:'rgb-image-v1',type:'image',scale:2,frames:1,spatialMultiple:2}});
    const accept = vi.fn();
    const html = renderToStaticMarkup(createElement(ModelInstallConsent, { entry, busy: false, message: '', onClose: () => {}, onAccept: accept }));
    for (const text of [entry.name,entry.author,entry.source,entry.license,entry.licenseUrl,entry.files[0].sha256,'12,345','Accept and install','Cancel']) expect(html).toContain(text);
    expect(accept).not.toHaveBeenCalled();
  });
  it('shows how far a diffusion model download is and lets it be stopped', () => {
    const entry = componentEntrySchema.parse({ id:'d',version:'1',name:'D',author:'A',source:'https://huggingface.co/a/b',license:'Apache 2.0',licenseUrl:'https://www.apache.org/licenses/LICENSE-2.0',kind:'diffusion',platforms:['linux'],vendors:['nvidia'],channel:'experimental',notes:'',files:[{path:'n.safetensors',url:`https://huggingface.co/a/b/resolve/${'0'.repeat(40)}/n.safetensors`,sha256:'a'.repeat(64),bytes:7e9}],diffusion:{runner:'vosr2',weights:{n:'n.safetensors'}} });
    const html = renderToStaticMarkup(createElement(ModelInstallConsent, { entry, busy: true, message: '', progress: { id: 'd', received: 3.5e9, total: 7e9 }, onClose: () => {}, onAccept: () => {} }));
    for (const text of ['Downloaded 3.5 GB of 7.0 GB', 'width:50%', 'Stop download', 'about 14 GB of free disk space']) expect(html).toContain(text);
  });
  it('says plainly that you stopped a download, and shows only the reason of a real error', () => {
    const ipc = (text: string) => new Error(`Error invoking remote method 'model-catalog-install': ${text}`);
    expect(installMessage(ipc('DownloadError: Downloading VOSR2 (transformer.safetensors) was cancelled.'))).toBe('Download stopped. Accept and install goes on from where it stopped.');
    expect(installMessage(ipc('Error: Not enough free disk space.'))).toBe('Not enough free disk space.');
  });
});
