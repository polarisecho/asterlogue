import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const defaultContextSettings: ContextSettings = {
  mode: 'dynamic', rawRounds: 10, rawTokens: 16384, switchBelow: .14, extendAbove: .35, pressure: 75, target: 40, upper: 90,
};
export interface ContextSettings {
  mode: 'dynamic' | 'fixed' | 'pressure';
  rawRounds: number;
  rawTokens: number;
  switchBelow: number;
  extendAbove: number;
  pressure: number;
  target: number;
  upper: number;
}
export interface UserSettings {
  baseUrl: string;
  model: string;
  apiKey: string;
  identity?: string;
  preferences?: string;
  context?: ContextSettings;
}

export function contextSettings(saved?: Partial<ContextSettings>): ContextSettings {
  const settings = { ...defaultContextSettings, ...saved };
  if (saved?.upper === undefined) settings.upper = Math.max(settings.upper, settings.pressure + 1);
  return settings;
}

export function readSettings(path: string): Partial<UserSettings> {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Partial<UserSettings> }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

export function updateSettings(path: string, current: UserSettings, body: Record<string, unknown>): UserSettings {
  const field = (key: string, previous: string, limit: number) => {
    if (!(key in body)) return previous;
    if (typeof body[key] !== 'string' || body[key].length > limit) throw new Error('设置有不支持的长度或格式');
    return body[key].trim();
  };
  const baseUrl = field('baseUrl', current.baseUrl, 500).replace(/\/+$/, '');
  const target = new URL(baseUrl);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash || target.search)
    throw new Error('API 地址需要是 HTTP 或 HTTPS 基址');
  const model = field('model', current.model, 256);
  if (!model) throw new Error('请填写模型 ID');
  const context = contextSettings(current.context);
  if (body.context && typeof body.context === 'object') {
    const requested = body.context as Partial<ContextSettings>;
    if (requested.mode !== undefined) {
      if (!['dynamic', 'fixed', 'pressure'].includes(requested.mode)) throw new Error('请选择有效的压缩模式');
      context.mode = requested.mode;
    }
    for (const key of ['rawRounds', 'rawTokens', 'switchBelow', 'extendAbove', 'pressure', 'target', 'upper'] as const) {
      const value = requested[key];
      if (value !== undefined) context[key] = value;
    }
  }
  if (!Number.isInteger(context.rawRounds) || context.rawRounds < 1 || context.rawRounds > 100 ||
      !Number.isInteger(context.rawTokens) || context.rawTokens < 512 || context.rawTokens > 262144)
    throw new Error('完整保留轮数应为 1–100，历史预算为 512–262144 token');
  if (!Number.isFinite(context.switchBelow) || !Number.isFinite(context.extendAbove) ||
    context.switchBelow < 0 || context.extendAbove > 1 || context.switchBelow >= context.extendAbove)
    throw new Error('相关度阈值需要在 0–1 之间，切题阈值应小于扩展阈值');
  if (!Number.isInteger(context.target) || !Number.isInteger(context.pressure) || !Number.isInteger(context.upper) ||
    context.target < 5 || context.target >= context.pressure || context.pressure >= context.upper || context.upper > 99)
    throw new Error('请设置 5% ≤ 回落目标 < 轮间压缩触发 < 占用上限 ≤ 99%');
  const value = {
    baseUrl, model, context,
    apiKey: body.clearApiKey === true ? '' : field('apiKey', current.apiKey, 4096) || current.apiKey,
    identity: field('identity', current.identity ?? '', 24000),
    preferences: field('preferences', current.preferences ?? '', 24000),
  };
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return value;
}
