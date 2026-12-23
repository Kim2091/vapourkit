import * as fs from 'fs-extra';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import { z } from 'zod';
import {
  CURATED_SCRIPT_PACKAGES,
  PYPI_USER_AGENT,
  RepositoryBlock,
  buildConstraintLines,
  checkedPyPiPackage,
  evaluatePyPiPackage,
  isManagedPackage,
  isValidPyPiPackageName,
  pypiPackageRecordSchema,
  type PyPiPackageRecord,
  type PyPiWheelFile,
} from './filterRepositoryPolicy';
import type { RepositoryEntry } from './filterRepositoryTypes';
import { PATHS, PYPI_EXTRA_INDEX_ARGS } from './constants';
import { heldVapourSynthVersion } from './pythonEnv/keptPackages';
import { normalizePackageName } from './packageNames';
import { pipInstall, pipList, pipUninstall, throwIfFailed, withPipLock } from './pip';
import { syncApi3Bridge } from './api3Bridge';
import { setupVSEnvironment } from './utils';
import { TemplateManager } from './templateManager';
import { logger } from './logger';
import { HOST } from './platform/host';

const PYPI_SIMPLE_URL = 'https://pypi.org/simple/';
const VS_WHEELS_SIMPLE_URL = 'https://jaded-encoding-thaumaturgy.github.io/vs-wheels/simple/';
const CONCURRENCY = 6;
const REQUEST_TIMEOUT_MS = 20_000;

interface CachedPackageEntry {
  etag?: string;
  record: PyPiPackageRecord;
}

interface CatalogCache {
  schema: 1;
  simpleEtag?: string;
  simpleNames: string[];
  packages: Record<string, CachedPackageEntry>;
}

interface InstalledTemplateLedger {
  [packageId: string]: string[];
}

const rawPypiJsonSchema = z.object({
  info: z.object({
    name: z.string(),
    version: z.string(),
    summary: z.string().nullable().optional(),
    requires_dist: z.array(z.string()).nullable().optional(),
    home_page: z.string().nullable().optional(),
    project_url: z.string().nullable().optional(),
    project_urls: z.record(z.string(), z.string()).nullable().optional(),
  }),
  urls: z.array(z.object({
    filename: z.string(),
    url: z.string().url(),
    packagetype: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    upload_time_iso_8601: z.string().optional(),
    yanked: z.boolean().optional(),
  })).default([]),
  releases: z.record(z.string(), z.array(z.object({
    upload_time_iso_8601: z.string().optional(),
  }).passthrough())).optional(),
});

let recordsCache: Map<string, PyPiPackageRecord> = new Map();
let installing = false;

function catalogCachePath(): string {
  return path.join(PATHS.CONFIG, 'pypi-filter-catalog.json');
}

function templateLedgerPath(): string {
  return path.join(PATHS.CONFIG, 'pypi-installed-templates.json');
}

function runPythonSnippet(code: string, args: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      PATHS.PYTHON,
      ['-I', '-c', code, ...args],
      { env: setupVSEnvironment(PATHS.PYTHON), windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr || error.message));
        else resolve(stdout);
      },
    );
  });
}

async function fetchWithRetry(url: string, headers: Record<string, string>, retries = 2): Promise<Response> {
  let attempt = 0;
  while (true) {
    const response = await fetch(url, {
      headers: { 'User-Agent': PYPI_USER_AGENT, ...headers },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if ((response.status === 429 || response.status >= 500) && attempt < retries) {
      const retryAfter = Number(response.headers.get('retry-after'));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 10_000)
        : 400 * 2 ** attempt;
      attempt++;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      continue;
    }
    return response;
  }
}

function pickWebsite(info: z.infer<typeof rawPypiJsonSchema>['info'], normId: string): string {
  const urls = info.project_urls ?? {};
  for (const key of ['Repository', 'Source', 'Source Code', 'Homepage', 'Home']) {
    const hit = Object.entries(urls).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
    if (hit && /^https?:\/\//i.test(hit)) return hit;
  }
  if (info.home_page && /^https?:\/\//i.test(info.home_page)) return info.home_page;
  return `https://pypi.org/project/${normId}/`;
}

function parsePypiJsonToRecord(
  raw: unknown,
  sourceIndex: 'pypi' | 'vs-wheels' = 'pypi',
): PyPiPackageRecord {
  const parsed = rawPypiJsonSchema.parse(raw);
  const id = normalizePackageName(parsed.info.name);
  const created = extractEarliestUpload(parsed.releases) ?? extractLatestUpload(parsed.urls);
  const updated = extractLatestUpload(parsed.urls);

  return pypiPackageRecordSchema.parse({
    id,
    name: parsed.info.name,
    version: parsed.info.version,
    summary: (parsed.info.summary ?? '').trim(),
    requiresDist: parsed.info.requires_dist ?? [],
    created,
    updated,
    website: pickWebsite(parsed.info, id),
    urls: parsed.urls.map(u => ({
      filename: u.filename,
      url: u.url,
      packagetype: u.packagetype ?? '',
      size: u.size,
      upload_time_iso_8601: u.upload_time_iso_8601,
      yanked: u.yanked,
    })),
    sourceIndex,
  });
}

function extractEarliestUpload(
  releases: Record<string, Array<{ upload_time_iso_8601?: string }>> | undefined,
): string | undefined {
  if (!releases) return undefined;
  let minIso: string | undefined;
  let minTime = Infinity;
  for (const files of Object.values(releases)) {
    for (const file of files) {
      if (!file.upload_time_iso_8601) continue;
      const t = Date.parse(file.upload_time_iso_8601);
      if (Number.isFinite(t) && t < minTime) {
        minTime = t;
        minIso = file.upload_time_iso_8601;
      }
    }
  }
  return minIso;
}

function extractLatestUpload(urls: Array<{ upload_time_iso_8601?: string }>): string | undefined {
  let maxIso: string | undefined;
  let maxTime = -Infinity;
  for (const file of urls) {
    if (!file.upload_time_iso_8601) continue;
    const t = Date.parse(file.upload_time_iso_8601);
    if (Number.isFinite(t) && t > maxTime) {
      maxTime = t;
      maxIso = file.upload_time_iso_8601;
    }
  }
  return maxIso;
}

async function fetchSimpleCandidateNames(cache: CatalogCache): Promise<{ names: string[]; simpleEtag?: string }> {
  const headers: Record<string, string> = { Accept: 'application/vnd.pypi.simple.v1+json' };
  if (cache.simpleEtag && cache.simpleNames.length > 0) {
    headers['If-None-Match'] = cache.simpleEtag;
  }

  const res = await fetchWithRetry(PYPI_SIMPLE_URL, headers);
  let names: string[];
  let simpleEtag = cache.simpleEtag;

  if (res.status === 304 && cache.simpleNames.length > 0) {
    names = [...cache.simpleNames];
  } else if (res.ok) {
    const data = (await res.json()) as { projects?: Array<{ name?: string }> };
    names = (data.projects ?? [])
      .map(p => p.name)
      .filter((n): n is string => typeof n === 'string' && /vapoursynth/i.test(n))
      .map(normalizePackageName);
    simpleEtag = res.headers.get('etag') ?? undefined;
  } else {
    throw new Error(`PyPI simple index request failed (${res.status} ${res.statusText})`);
  }

  const candidateSet = new Set<string>(names);
  for (const curated of CURATED_SCRIPT_PACKAGES) {
    candidateSet.add(normalizePackageName(curated));
  }

  // Merge JET vs-wheels index (best-effort; do not fail if unreachable).
  try {
    const vsWheelsRes = await fetchWithRetry(VS_WHEELS_SIMPLE_URL, {});
    if (vsWheelsRes.ok) {
      const html = await vsWheelsRes.text();
      for (const match of html.matchAll(/>([^<]+)<\/a>/gi)) {
        const pkg = normalizePackageName(match[1]);
        if (pkg && isValidPyPiPackageName(pkg)) {
          candidateSet.add(pkg);
        }
      }
    }
  } catch (error) {
    logger.warn('Failed to read vs-wheels simple index:', error);
  }

  return { names: [...candidateSet].sort(), simpleEtag };
}

async function fetchVsWheelsFiles(normName: string): Promise<PyPiWheelFile[]> {
  try {
    const res = await fetchWithRetry(`${VS_WHEELS_SIMPLE_URL}${normName}/`, {});
    if (!res.ok) return [];
    const html = await res.text();
    const wheels: PyPiWheelFile[] = [];
    for (const match of html.matchAll(/href="([^"]+\.whl)(?:#[^"]*)?"[^>]*>([^<]+)<\/a>/gi)) {
      const href = match[1];
      const filename = match[2].trim();
      const absUrl = new URL(href, `${VS_WHEELS_SIMPLE_URL}${normName}/`).toString();
      wheels.push({ filename, url: absUrl, packagetype: 'bdist_wheel' });
    }
    return wheels;
  } catch {
    return [];
  }
}

async function fetchPackageRecord(
  normName: string,
  cached?: CachedPackageEntry,
): Promise<CachedPackageEntry | null> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  const res = await fetchWithRetry(`https://pypi.org/pypi/${encodeURIComponent(normName)}/json`, headers);
  if (res.status === 304 && cached) {
    return cached;
  }
  if (res.status === 404) {
    // Check if the package exists exclusively on JET vs-wheels.
    const vsWheels = await fetchVsWheelsFiles(normName);
    if (vsWheels.length === 0) return null;
    const latest = vsWheels[vsWheels.length - 1];
    const verMatch = /-([^-]+)-(?:py|cp)/.exec(latest.filename);
    return {
      record: pypiPackageRecordSchema.parse({
        id: normName,
        name: normName,
        version: verMatch?.[1] ?? '0.0.0',
        summary: 'Hosted on JET vs-wheels index',
        requiresDist: [],
        website: VS_WHEELS_SIMPLE_URL,
        urls: vsWheels,
        sourceIndex: 'vs-wheels',
      }),
    };
  }
  if (!res.ok) {
    logger.warn(`Skipping ${normName}: PyPI metadata returned ${res.status}`);
    return cached ?? null;
  }

  const raw = await res.json();
  const record = parsePypiJsonToRecord(raw, 'pypi');
  return {
    etag: res.headers.get('etag') ?? undefined,
    record,
  };
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function loadCatalogCache(): Promise<CatalogCache> {
  const raw = await fs.readJson(catalogCachePath()).catch(() => null);
  if (raw && typeof raw === 'object' && (raw as CatalogCache).schema === 1 && Array.isArray((raw as CatalogCache).simpleNames)) {
    return raw as CatalogCache;
  }
  return { schema: 1, simpleNames: [], packages: {} };
}

async function readInstalledState(): Promise<{ names: Set<string>; packages: Array<{ name: string; version: string }> }> {
  const packages = (await pipList().catch(() => null)) ?? [];
  const names = new Set<string>(packages.map(p => normalizePackageName(p.name)));
  return { names, packages };
}

async function inspectLoadedPlugins(): Promise<Array<{ identifier: string; namespace: string; functions: Array<{ name: string; signature: string; returns: string }> }>> {
  try {
    const out = await runPythonSnippet(
      `import json, vapoursynth as vs
res = []
for p in vs.core.plugins():
  res.append({'identifier': p.identifier, 'namespace': p.namespace, 'functions': [{'name': f.name, 'signature': f.signature, 'returns': f.return_signature} for f in p.functions()]})
print(json.dumps(res))`,
    );
    return JSON.parse(out);
  } catch {
    return [];
  }
}

export async function listRepository(refresh: boolean): Promise<RepositoryEntry[]> {
  let cache = await loadCatalogCache();

  if (refresh || Object.keys(cache.packages).length === 0) {
    const { names, simpleEtag } = await fetchSimpleCandidateNames(cache);
    const fetched = await mapConcurrent(names, CONCURRENCY, async name => {
      const entry = await fetchPackageRecord(name, cache.packages[name]);
      return [name, entry] as const;
    });

    const nextPackages: Record<string, CachedPackageEntry> = {};
    for (const [name, entry] of fetched) {
      if (entry) nextPackages[name] = entry;
    }

    cache = {
      schema: 1,
      simpleEtag,
      simpleNames: names,
      packages: nextPackages,
    };
    await fs.ensureDir(PATHS.CONFIG);
    await fs.writeJson(catalogCachePath(), cache);
  }

  recordsCache = new Map(Object.entries(cache.packages).map(([k, v]) => [k, v.record]));
  const { names: installedNames } = await readInstalledState();

  return [...recordsCache.values()].map(record => evaluatePyPiPackage(record, installedNames));
}

export async function lookupRepositoryPackage(rawName: string): Promise<RepositoryEntry> {
  const trimmed = rawName.trim();
  if (!isValidPyPiPackageName(trimmed)) {
    throw new Error(`Invalid PyPI package name: "${rawName}".`);
  }
  const norm = normalizePackageName(trimmed);
  const cache = await loadCatalogCache();
  const fetched = await fetchPackageRecord(norm, cache.packages[norm]);
  if (!fetched) {
    throw new Error(`Package "${trimmed}" was not found on PyPI or vs-wheels.`);
  }

  cache.packages[norm] = fetched;
  if (!cache.simpleNames.includes(norm)) {
    cache.simpleNames.push(norm);
  }
  recordsCache.set(norm, fetched.record);
  await fs.ensureDir(PATHS.CONFIG);
  await fs.writeJson(catalogCachePath(), cache);

  const { names: installedNames } = await readInstalledState();
  return evaluatePyPiPackage(fetched.record, installedNames);
}

async function readTemplateLedger(): Promise<InstalledTemplateLedger> {
  const data = await fs.readJson(templateLedgerPath()).catch(() => null);
  return data && typeof data === 'object' ? (data as InstalledTemplateLedger) : {};
}

async function writeTemplateLedger(ledger: InstalledTemplateLedger): Promise<void> {
  await fs.ensureDir(PATHS.CONFIG);
  await fs.writeJson(templateLedgerPath(), ledger);
}

export async function installRepositoryPackage(id: string): Promise<{ message: string }> {
  if (installing) {
    throw new Error('Another filter installation is already running.');
  }
  installing = true;
  let stage: string | null = null;
  const createdTemplates: string[] = [];

  try {
    if (!recordsCache.size) {
      await listRepository(false);
    }
    const norm = normalizePackageName(id);
    let record = recordsCache.get(norm);
    if (!record) {
      if (!isValidPyPiPackageName(id)) {
        throw new Error(`Unknown or invalid PyPI package: ${id}`);
      }
      const fetched = await fetchPackageRecord(norm);
      if (!fetched) {
        throw new Error(`Package not found on PyPI: ${id}`);
      }
      record = fetched.record;
      recordsCache.set(norm, record);
    }

    const { wheel } = checkedPyPiPackage(record);
    const manager = new TemplateManager();

    const message = await withPipLock(async () => {
      const beforePlugins = await inspectLoadedPlugins();
      const beforeIds = new Set(beforePlugins.map(p => p.identifier));
      const { packages: installedPkgs } = await readInstalledState();

      stage = await fs.mkdtemp(path.join(os.tmpdir(), 'vapourkit-pypi-'));
      const constraintPath = path.join(stage, 'constraints.txt');
      const constraints = buildConstraintLines(await heldVapourSynthVersion(), installedPkgs);
      await fs.writeFile(constraintPath, constraints.join('\n') + '\n', 'utf8');

      const step = `Installing ${record.name}`;
      throwIfFailed(await pipInstall([`${record.name}==${record.version}`], {
        step,
        // The short-path alias pip needs on Windows; a no-op elsewhere.
        shortPrefix: true,
        extraArgs: ['--prefer-binary', '--constraint', constraintPath, ...PYPI_EXTRA_INDEX_ARGS],
      }), step);

      if (HOST === 'win32') {
        await syncApi3Bridge(PATHS.PLUGINS);
      }

      const afterPlugins = await inspectLoadedPlugins();
      const newPlugins = afterPlugins.filter(p => !beforeIds.has(p.identifier));

      const existingTemplates = new Set((await manager.loadTemplates()).map(t => t.name));
      for (const plugin of newPlugins) {
        if (!/^\w+$/.test(plugin.namespace)) continue;
        for (const fn of plugin.functions) {
          if (!/^\w+$/.test(fn.name) || fn.returns !== 'clip:vnode;') continue;
          const args = fn.signature.split(';').filter(Boolean);
          if (!args[0]?.match(/^[\w]+:vnode$/) || args.slice(1).some(arg => !arg.split(':').includes('opt'))) continue;
          const templateName = `PyPI ${plugin.namespace} ${fn.name}`;
          if (existingTemplates.has(templateName)) continue;
          createdTemplates.push(templateName);
          await manager.saveTemplate({
            name: templateName,
            category: ['PyPI'],
            description: record.summary,
            code: `clip = core.${plugin.namespace}.${fn.name}(clip)`,
          });
          existingTemplates.add(templateName);
        }
      }

      if (createdTemplates.length > 0) {
        const ledger = await readTemplateLedger();
        ledger[norm] = [...new Set([...(ledger[norm] ?? []), ...createdTemplates])];
        await writeTemplateLedger(ledger);
      }

      const sizeNote = wheel.size ? ` (${(wheel.size / 1024 / 1024).toFixed(1)} MiB)` : '';
      return `Installed ${record.name} ${record.version}${sizeNote}. Added ${createdTemplates.length} single-clip filter template(s). Close and reopen any preview to load new plugins.`;
    }, { label: `Installing ${record.name}` });

    return { message };
  } catch (error) {
    const manager = new TemplateManager();
    for (const name of createdTemplates) {
      await manager.rollbackCreatedTemplate(name).catch(() => {});
    }
    throw error;
  } finally {
    installing = false;
    if (stage) await fs.remove(stage).catch(() => {});
  }
}

export async function uninstallRepositoryPackage(id: string): Promise<{ message: string }> {
  if (installing) {
    throw new Error('Another filter installation is already running.');
  }
  const norm = normalizePackageName(id);
  if (!isValidPyPiPackageName(id)) {
    throw new Error(`Invalid PyPI package name: ${id}`);
  }
  if (isManagedPackage(norm)) {
    throw new RepositoryBlock('managed', `${id} is managed by Vapourkit and cannot be uninstalled here.`);
  }

  installing = true;
  try {
    return await withPipLock(async () => {
      const step = `Uninstalling ${norm}`;
      throwIfFailed(await pipUninstall([norm], { step, shortPrefix: true }), step);

      const ledger = await readTemplateLedger();
      const recorded = ledger[norm] ?? [];
      const manager = new TemplateManager();
      let removedTemplates = 0;
      for (const name of recorded) {
        await manager.rollbackCreatedTemplate(name).catch(() => {});
        removedTemplates++;
      }
      if (recorded.length > 0) {
        delete ledger[norm];
        await writeTemplateLedger(ledger);
      }

      return {
        message: `Uninstalled ${norm}${removedTemplates > 0 ? ` and removed ${removedTemplates} generated filter template(s)` : ''}.`,
      };
    }, { label: `Uninstalling ${norm}` });
  } finally {
    installing = false;
  }
}
