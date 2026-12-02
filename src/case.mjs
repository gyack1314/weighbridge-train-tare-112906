// Loading and light validation for synthetic case bundles.

import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CASE_FILE = fileURLToPath(new URL('../inputs/case.json', import.meta.url));

export class CaseFormatError extends Error {
  constructor(file, message, cause) {
    super(`${file}：${message}`, { cause });
    this.name = 'CaseFormatError';
    this.file = file;
  }
}

/**
 * Resolve a user-supplied path to a case JSON file.
 * A directory is accepted and `case.json` inside it is used.
 */
export async function resolveCaseFile(target) {
  if (!target) {
    return DEFAULT_CASE_FILE;
  }
  const absolute = resolve(target);
  let stats;
  try {
    stats = await stat(absolute);
  } catch (error) {
    throw new CaseFormatError(basename(absolute), '找不到资料路径：' + absolute, error);
  }
  if (stats.isDirectory()) {
    const preferred = join(absolute, 'case.json');
    try {
      await readFile(preferred);
      return preferred;
    } catch {
      const entries = (await readdir(absolute, { withFileTypes: true }))
        .filter(e => e.isFile() && e.name.endsWith('.json'))
        .sort((a, b) => a.name < b.name ? -1 : 1);
      if (entries.length === 0) throw new CaseFormatError(absolute, '目录中没有 JSON 资料');
      return join(absolute, entries[0].name);
    }
  }
  return absolute;
}

/** Parse and validate the outer shape of a case file. */
export async function loadCase(target) {
  const file = await resolveCaseFile(target);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new CaseFormatError(basename(file), '无法读取资料', error);
  }
  if (!text.trim()) throw new CaseFormatError(basename(file), '空资料');
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new CaseFormatError(basename(file), 'JSON 解析失败：' + error.message, error);
  }
  if (data === null || Array.isArray(data) || typeof data !== 'object') {
    throw new CaseFormatError(basename(file), 'JSON 资料应为对象');
  }
  validateCaseShape(data, basename(file));
  return { file, data };
}

export function validateCaseShape(c, file = 'case.json') {
  const needArray = (key) => {
    if (!Array.isArray(c[key])) throw new CaseFormatError(file, `缺少数组字段 ${key}`);
  };
  const needObject = (key) => {
    if (c[key] == null || typeof c[key] !== 'object' || Array.isArray(c[key])) {
      throw new CaseFormatError(file, `缺少对象字段 ${key}`);
    }
  };
  needArray('reports');
  needObject('spacing');
  needObject('rigs');
  for (const report of c.reports) {
    if (!report || typeof report !== 'object') throw new CaseFormatError(file, 'reports 含非对象记录');
    for (const key of ['id', 'rig', 'direction', 'axles', 'weight']) {
      if (report[key] === undefined) throw new CaseFormatError(file, `读数 ${report.id ?? '?'} 缺少字段 ${key}`);
    }
    if (!Array.isArray(report.axles)) throw new CaseFormatError(file, `读数 ${report.id} 的 axles 应为数组`);
  }
  for (const [rigId, config] of Object.entries(c.rigs)) {
    if (!Array.isArray(config) || config.length !== 2) {
      throw new CaseFormatError(file, `rigs.${rigId} 应为 [牵引头, 载车板] 二元配置`);
    }
  }
  if (c.events != null && !Array.isArray(c.events)) {
    throw new CaseFormatError(file, 'events 应为数组');
  }
}
