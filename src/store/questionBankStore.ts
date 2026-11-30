import { create } from 'zustand';
import { persist, createJSONStorage, type StateStorage } from 'zustand/middleware';
import { QuestionBank, Question, BankImageInfo } from '../types';
import { getStoreValue, setStoreValue } from '../utils/tauriStore';
import { loadBuiltInBanks, isBuiltInBank } from '../utils/builtInBanks';
import { sortByName, sortById } from '../utils/sortUtils';

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
}

interface QuestionBankState {
  applySyncedBanks: (banks: QuestionBank[]) => Promise<void>;
  banks: QuestionBank[];
  isLoaded: boolean;
  loadBanks: () => Promise<void>;
  addBank: (bank: Omit<QuestionBank, 'id' | 'createdAt' | 'updatedAt'>) => string;
  updateBank: (id: string, updates: Partial<QuestionBank>) => void;
  updateBankWithSha: (id: string, updates: Partial<QuestionBank>, sha: string, images?: BankImageInfo[]) => void;
  deleteBank: (id: string) => void;
  getBank: (id: string) => QuestionBank | undefined;
  addQuestion: (bankId: string, question: Omit<Question, 'id'>) => void;
  updateQuestion: (bankId: string, questionId: string, updates: Partial<Question>) => void;
  deleteQuestion: (bankId: string, questionId: string) => void;
  importBank: (bank: QuestionBank) => string;
  importBankWithSha: (bank: Omit<QuestionBank, 'id' | 'createdAt' | 'updatedAt'>, sha: string, filename: string, images?: BankImageInfo[]) => string;
}

const saveUserBanks = async (banks: QuestionBank[]) => {
  const userBanks = banks.filter(bank => !isBuiltInBank(bank.id));
  await setStoreValue('question-banks', userBanks);
};

// 保存内置题库的更新信息（sourceSha、images，以及**题目内容本身**）
const BANK_UPDATES_KEY = 'built-in-bank-updates';

interface BuiltInBankUpdate {
  id: string;
  name?: string;
  description?: string;
  questions?: Question[];
  sourceSha?: string;
  images?: BankImageInfo[];
  sourceFilename?: string;
  sourceBankId?: string;
  sourceUpdatedAt?: string;
  sourceType?: 'system' | 'user';
}

const saveBuiltInBankUpdates = async (banks: QuestionBank[]) => {
  const builtInBanks = banks.filter(bank => isBuiltInBank(bank.id));
  // ⚠️ 必须连题目内容一起持久化。
  // 历史缺陷：这里只存 sourceSha/images，内置题库的 questions 没有任何持久化路径
  // （partialize 又整体排除内置题库）。于是「更新题库」只在内存里生效，
  // 重启后 questions 仍来自安装包内冻结的 Question_bank/public/banks/*.json，
  // 而 sourceSha 已经写成远端的值 → 界面显示「已是最新」，
  // 数据静默回退且用户再也无法触发更新。
  const updates: BuiltInBankUpdate[] = builtInBanks.map(bank => ({
    id: bank.id,
    name: bank.name,
    description: bank.description,
    questions: bank.questions,
    sourceSha: bank.sourceSha,
    images: bank.images,
    sourceFilename: bank.sourceFilename,
    sourceBankId: bank.sourceBankId,
    sourceUpdatedAt: bank.sourceUpdatedAt,
    sourceType: bank.sourceType
  }));
  await setStoreValue(BANK_UPDATES_KEY, updates);
};

const loadBuiltInBankUpdates = async (): Promise<Map<string, Partial<QuestionBank>>> => {
  const updates = await getStoreValue<BuiltInBankUpdate[]>(BANK_UPDATES_KEY, []);
  const map = new Map<string, Partial<QuestionBank>>();
  updates.forEach(update => {
    const hasQuestions = Array.isArray(update.questions) && update.questions.length > 0;
    map.set(update.id, {
      // 只有持久化里确实带题目时才覆盖内容，兼容旧存档（旧存档没有 questions 字段）
      ...(hasQuestions
        ? { name: update.name, description: update.description, questions: update.questions }
        : {}),
      sourceSha: update.sourceSha,
      images: update.images,
      sourceFilename: update.sourceFilename,
      sourceBankId: update.sourceBankId,
      sourceUpdatedAt: update.sourceUpdatedAt,
      sourceType: update.sourceType
    });
  });
  return map;
};

/**
 * 题库数据可能超过浏览器 localStorage 配额（约 5MB），setItem 会抛 QuotaExceededError。
 * persist 在 set 时同步写入，抛错会中断调用方（表现为「加载题库失败」+ 未处理的 Promise 拒绝）。
 * 这里吞掉缓存写入失败：内存与 tauriStore 文件仍保存，只放弃这份浏览器缓存。
 */
const warnedStorageKeys = new Set<string>();
const safeLocalStorage: StateStorage = {
  getItem: (name) => {
    try {
      return localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    try {
      localStorage.setItem(name, value);
    } catch (error) {
      if (!warnedStorageKeys.has(name)) {
        warnedStorageKeys.add(name);
        console.warn(`[questionBankStore] 本地缓存写入失败，已跳过（${name}）:`, error);
      }
    }
  },
  removeItem: (name) => {
    try {
      localStorage.removeItem(name);
    } catch {
      // 忽略清理失败
    }
  }
};

export const useQuestionBankStore = create<QuestionBankState>()(
  persist(
    (set, get) => ({
      banks: [],
      isLoaded: false,
      
      loadBanks: async () => {
        // 获取当前状态中已有的用户题库（可能由 zustand persist 从 localStorage 恢复）
        const existingUserBanks = get().banks.filter(bank => !isBuiltInBank(bank.id));
        
        // 并行加载本地数据，避免阻塞
        const [builtInBanks, loadedUserBanks, builtInUpdates] = await Promise.all([
          loadBuiltInBanks(),
          getStoreValue<QuestionBank[]>('question-banks', []),
          loadBuiltInBankUpdates()
        ]);
        
        // 合并用户题库：以加载的数据为主，与现有数据合并
        // 防止 tauriStore 为空时覆盖掉 zustand persist 已恢复的数据
        const userBankMap = new Map<string, QuestionBank>();
        
        // 先添加现有题库（作为后备）
        for (const bank of existingUserBanks) {
          userBankMap.set(bank.id, bank);
        }
        
        // 再用加载的题库覆盖（优先使用 tauriStore 的数据）
        for (const bank of loadedUserBanks) {
          userBankMap.set(bank.id, bank);
        }
        
        const mergedUserBanks = Array.from(userBankMap.values());
        
        // 如果加载的数据为空但现有数据有内容，将现有数据同步回 tauriStore
        if (loadedUserBanks.length === 0 && existingUserBanks.length > 0) {
          console.log('[loadBanks] tauriStore 中用户题库为空，从 localStorage 恢复并同步回 store');
          saveUserBanks([...existingUserBanks]);
        }
        
        // 先使用本地数据快速显示界面
        const mergedBuiltInBanks = builtInBanks.map(bank => {
          const updates = builtInUpdates.get(bank.id);
          if (updates) {
            return { ...bank, ...updates };
          }
          return bank;
        });
        
        // 内置题库按 id 字典序排序
        const sortBuiltInById = sortById<QuestionBank>;
        // 用户题库按名称字典序排序
        const sortUserByName = sortByName<QuestionBank>;
        
        const sortedBuiltInBanks = mergedBuiltInBanks.sort(sortBuiltInById);
        const sortedUserBanks = mergedUserBanks.sort(sortUserByName);
        
        const allBanks = [...sortedBuiltInBanks, ...sortedUserBanks];
        set({ banks: allBanks, isLoaded: true });
        
        // 云端资源仅由用户手动获取；启动时保留与本地内容对应的 SHA。
      },
      
      applySyncedBanks: async (incoming) => {
        const map = new Map(incoming.filter(b => !isBuiltInBank(b.id)).map(b => [b.id, b]));
        const banks = get().banks.map(b => map.get(b.id) ?? b);
        for (const bank of map.values()) if (!banks.some(b => b.id === bank.id)) banks.push(bank);
        set({ banks });
        await saveUserBanks(banks);
      },
      addBank: (bankData) => {
        const id = generateId();
        const now = new Date().toISOString();
        const bank: QuestionBank = {
          ...bankData,
          id,
          createdAt: now,
          updatedAt: now
        };
        set((state) => {
          const newBanks = [...state.banks, bank];
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
        return id;
      },
      
      updateBank: (id, updates) => {
        if (isBuiltInBank(id)) {
          console.warn('Cannot update built-in bank');
          return;
        }
        set((state) => {
          const newBanks = state.banks.map((bank) =>
            bank.id === id
              ? { ...bank, ...updates, updatedAt: new Date().toISOString() }
              : bank
          );
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
      },
      
      updateBankWithSha: (id, updates, sha, images) => {
        set((state) => {
          const newBanks = state.banks.map((bank) =>
            bank.id === id
              ? { ...bank, ...updates, sourceSha: sha, images, updatedAt: new Date().toISOString() }
              : bank
          );
          // 保存用户题库到存储
          if (!isBuiltInBank(id)) {
            saveUserBanks(newBanks);
          } else {
            // 内置题库更新时，保存更新信息以便下次加载时恢复
            saveBuiltInBankUpdates(newBanks);
          }
          return { banks: newBanks };
        });
      },
      
      deleteBank: (id) => {
        if (isBuiltInBank(id)) {
          console.warn('Cannot delete built-in bank');
          return;
        }
        set((state) => {
          const newBanks = state.banks.filter((bank) => bank.id !== id);
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
      },
      
      getBank: (id) => {
        return get().banks.find((bank) => bank.id === id);
      },
      
      addQuestion: (bankId, questionData) => {
        if (isBuiltInBank(bankId)) {
          console.warn('Cannot add question to built-in bank');
          return;
        }
        const question: Question = {
          ...questionData,
          id: generateId()
        };
        set((state) => {
          const newBanks = state.banks.map((bank) =>
            bank.id === bankId
              ? {
                  ...bank,
                  questions: [...bank.questions, question],
                  updatedAt: new Date().toISOString()
                }
              : bank
          );
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
      },
      
      updateQuestion: (bankId, questionId, updates) => {
        if (isBuiltInBank(bankId)) {
          console.warn('Cannot update question in built-in bank');
          return;
        }
        set((state) => {
          const newBanks = state.banks.map((bank) =>
            bank.id === bankId
              ? {
                  ...bank,
                  questions: bank.questions.map((q) =>
                    q.id === questionId ? { ...q, ...updates } : q
                  ),
                  updatedAt: new Date().toISOString()
                }
              : bank
          );
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
      },
      
      deleteQuestion: (bankId, questionId) => {
        if (isBuiltInBank(bankId)) {
          console.warn('Cannot delete question from built-in bank');
          return;
        }
        set((state) => {
          const newBanks = state.banks.map((bank) =>
            bank.id === bankId
              ? {
                  ...bank,
                  questions: bank.questions.filter((q) => q.id !== questionId),
                  updatedAt: new Date().toISOString()
                }
              : bank
          );
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
      },
      
      importBank: (bank) => {
        const id = generateId();
        const now = new Date().toISOString();
        const newBank: QuestionBank = {
          ...bank,
          id,
          createdAt: now,
          updatedAt: now
        };
        set((state) => {
          const newBanks = [...state.banks, newBank];
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
        return id;
      },
      
      importBankWithSha: (bankData, sha, filename, images) => {
        const id = generateId();
        const now = new Date().toISOString();
        const newBank: QuestionBank = {
          ...bankData,
          id,
          sourceSha: sha,
          sourceFilename: filename,
          images,
          createdAt: now,
          updatedAt: now
        };
        set((state) => {
          const newBanks = [...state.banks, newBank];
          saveUserBanks(newBanks);
          return { banks: newBanks };
        });
        return id;
      }
    }),
    {
      name: 'question-banks',
      storage: createJSONStorage(() => safeLocalStorage),
      partialize: (state) => ({ banks: state.banks.filter(bank => !isBuiltInBank(bank.id)) }),
    }
  )
);
