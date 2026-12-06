/** @fileoverview 用户设置读写接线，保留原配置缓存实例初始化边界。 */

import { SETTINGS_FILE } from '../core/environment.mjs';
import { loadJson } from '../storage/cache/json-files.mjs';
import { normalizeFullSettings } from './schema.mjs';

/**
 * 读取用户设置并通过统一 Schema 归一化合并默认值，自动迁移旧版字段。
 */
export function loadSettings() {
  return normalizeFullSettings(loadJson(SETTINGS_FILE, {}));
}
