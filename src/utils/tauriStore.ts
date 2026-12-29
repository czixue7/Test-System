import type { Store } from '@tauri-apps/plugin-store';
import { isTauri } from './env';

let store: Store | null = null;
let storePromise: Promise<Store | null> | null = null;
let storeInitialized = false;

async function getStoreInstance(): Promise<Store | null> {
  if (store) return store;

  if (!storePromise) {
    storePromise = (async () => {
      try {
        const { Store: StoreClass } = await import('@tauri-apps/plugin-store');
        // 使用应用数据目录存储，确保移动端有写入权限
        store = await StoreClass.load('exam-store.json');
        storeInitialized = true;
        console.log('[tauriStore] Store initialized successfully');
        return store;
      } catch (error) {
        console.error('[tauriStore] Failed to initialize store:', error);
        storeInitialized = false;
        return null;
      }
    })();
  }

  return storePromise;
}

// 降级方案：使用 localStorage
function getLocalStorageKey(key: string): string {
  return `exam-store:${key}`;
}

// 检查是否在移动端的 WebView 环境中
const isMobileWebView = (): boolean => {
  if (typeof window === 'undefined') return false;
  const userAgent = window.navigator.userAgent.toLowerCase();
  return /android|iphone|ipad|ipod/.test(userAgent);
};

export async function getStoreValue<T>(key: string, defaultValue: T): Promise<T> {
  // 优先读 localStorage：setStoreValue 每次都是「先同步写 localStorage，再异步写 plugin-store」，
  // 因此 localStorage 里的值永远不旧于 store 插件。历史缺陷：曾优先读插件并在读到值时
  // 反写回 localStorage 备份 —— 一旦插件 save() 静默失败（文件被占用/体积过大），
  // 过期值会被反复读回并覆盖掉更新的备份，表现为「刚归档的版本记录消失」。
  try {
    const item = localStorage.getItem(getLocalStorageKey(key));
    if (item !== null) {
      return JSON.parse(item) as T;
    }
  } catch (e) {
    console.error('[tauriStore] Failed to read from localStorage:', e);
  }

  // localStorage 缺失（首次运行 / 被清理）时才回退到 store 插件，并回填备份
  if (!isTauri()) {
    return defaultValue;
  }

  try {
    const s = await getStoreInstance();
    if (s) {
      const value = await s.get<T>(key);
      if (value !== null && value !== undefined) {
        // 仅作为备份回填，此时 localStorage 本来就是空的
        try {
          localStorage.setItem(getLocalStorageKey(key), JSON.stringify(value));
        } catch (e) {
          // 忽略 localStorage 写入错误
        }
        return value;
      }
    }
  } catch (error) {
    console.error('[tauriStore] Failed to read from store:', error);
  }

  return defaultValue;
}

export function cacheStoreValue<T>(key: string, value: T): boolean {
  // 始终保存到 localStorage 作为备份
  try {
    localStorage.setItem(getLocalStorageKey(key), JSON.stringify(value));
    return true;
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
      // 题库等大数据会超出浏览器配额，这是可预期的降级，不应以错误级别打扰用户
      console.warn('[tauriStore] 本地缓存超出配额，已跳过浏览器备份:', key);
    } else {
      console.error('[tauriStore] Failed to save to localStorage:', e);
    }
    // 写入失败时清掉旧备份，避免后续读到「更旧的」localStorage 值（改用插件里的最新值）
    try {
      localStorage.removeItem(getLocalStorageKey(key));
    } catch (removeError) {
      // 忽略
    }
    return false;
  }
}

export async function setStoreValue<T>(key: string, value: T): Promise<void> {
  cacheStoreValue(key, value);

  // 如果不是 Tauri 环境，只使用 localStorage
  if (!isTauri()) {
    return;
  }

  // Tauri 环境：同时保存到 store 插件
  try {
    const s = await getStoreInstance();
    if (s) {
      await s.set(key, value);
      await s.save();
      console.log('[tauriStore] Saved to store:', key);
    } else {
      console.warn('[tauriStore] Store not available, data only saved to localStorage');
    }
  } catch (error) {
    console.error('[tauriStore] Failed to save to store:', error);
    // 即使 store 保存失败，localStorage 已经保存了，所以不抛出错误
  }
}

export async function removeStoreValue(key: string): Promise<void> {
  // 从 localStorage 删除
  try {
    localStorage.removeItem(getLocalStorageKey(key));
  } catch (e) {
    console.error('[tauriStore] Failed to remove from localStorage:', e);
  }

  // 如果不是 Tauri 环境，只操作 localStorage
  if (!isTauri()) {
    return;
  }

  // Tauri 环境：同时从 store 删除
  try {
    const s = await getStoreInstance();
    if (s) {
      await s.delete(key);
      await s.save();
    }
  } catch (error) {
    console.error('[tauriStore] Failed to remove from store:', error);
  }
}

// 强制保存所有数据（在应用退出前调用）
export async function flushStore(): Promise<void> {
  if (!isTauri()) return;

  try {
    const s = await getStoreInstance();
    if (s) {
      await s.save();
      console.log('[tauriStore] Store flushed');
    }
  } catch (error) {
    console.error('[tauriStore] Failed to flush store:', error);
  }
}

// 检查 store 是否可用
export function isStoreAvailable(): boolean {
  return storeInitialized;
}
