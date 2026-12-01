import React, { useState, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuestionBankStore } from '../store/questionBankStore';
import { useDataSourceStore } from '../store/dataSourceStore';
import { useThemeStore } from '../store/themeStore';
import { isBuiltInBank } from '../utils/builtInBanks';
import { Question } from '../types';
import { useSafeArea } from '../hooks/useSafeArea';
import Modal from '../components/Modal';

const STORAGE_KEY_CURRENT_BANK = 'current-bank-id';

const getGreeting = (): string => {
  const h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 12) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
};

// 首页副标题在时间问候之外轮换的励志短语
const ENCOURAGEMENTS = [
  '每天进步一点点，考试稳一点。',
  '今天多练一题，明天少慌一点。',
  '把不会的变成会的，就是进步。',
  '坚持刷题，答案会记住你。',
  '慢一点没关系，别停下就好。',
  '你今天的努力，考场上都算数。',
  '错题不是打击，是提分线索。',
  '先做完，再做好。',
  '书读百遍，其义自见。',
  '一次通过，从今天这页开始。',
  '不怕基础差，就怕不开始。',
  '每天半小时，胜过临时抱佛脚。',
  '题做三遍，胜过看十遍。',
  '稳稳复习，慢慢变强。',
  '专注眼前这一题。',
  '会的不丢分，不会的变会。',
  '今天的坚持，是明天的底气。',
  '别急，先把知识点吃透。',
  '复习没有捷径，但有方法。',
  '记不住的，就多写一遍。',
  '状态不好也学十分钟。',
  '每一次练习，都是在攒分。',
  '目标不大，每天达标。',
  '把时间花在能提分的地方。',
  '考前的每一天，都还有机会。',
  '不会就问，问完就会。',
  '认真对待每一道错题。',
  '从薄弱处下手，提分最快。',
  '学习是场马拉松，不是冲刺。',
  '今天也为自己加一分。',
  '先理解，再记忆，最后练习。',
  '不跟别人比，跟昨天的自己比。',
  '多看一眼笔记，少错一道题。',
  '你离及格线，可能只差几套题。',
  '想放弃时，再坚持五分钟。',
  '每天都有新收获，就是好消息。',
  '把大目标拆成今天的小任务。',
  '稳定发挥，就是最好的状态。',
  '学会一个知识点，就赚到了。',
  '别怕重复，熟练来自重复。',
];
const HERO_ROTATE_MS = 12000;
// 记录副标题轮换进度：Home 重新挂载时按离开时长继续轮换，
// 否则每次切回首页都从第一句问候重新开始，看起来像“一直不变”。
let heroRotation = { index: 0, at: Date.now() };

const Home: React.FC = () => {
  const navigate = useNavigate();
  const { banks } = useQuestionBankStore();
  const { initTheme, themeStyle } = useThemeStore();
  // 修改审批入口只给登录的管理员看，未登录或普通成员保持默认的四个 tab。
  const isAdmin = useDataSourceStore((state) => state.account?.role === 'admin');
  const safeArea = useSafeArea();

  const [showAddModal, setShowAddModal] = useState(false);
  const [currentBankId, setCurrentBankId] = useState<string | null>(null);
  const [isBankListExpanded, setIsBankListExpanded] = useState(false);
  const [bankListClosing, setBankListClosing] = useState(false);
  const [wrongQuestions, setWrongQuestions] = useState<Question[]>([]);
  const [favoriteQuestions, setFavoriteQuestions] = useState<Question[]>([]);
  const [commonQuestions, setCommonQuestions] = useState<Question[]>([]);
  // 首条为当前时段问候，其余为轮换的励志短语
  const [heroLines] = useState(() => [`${getGreeting()}，今天想学点什么？`, ...ENCOURAGEMENTS]);
  const [heroIndex, setHeroIndex] = useState(() => {
    // 按离开首页的时长补上错过的轮换次数，回来时直接显示当前该显示的那句
    const skipped = Math.floor((Date.now() - heroRotation.at) / HERO_ROTATE_MS);
    return (heroRotation.index + skipped) % heroLines.length;
  });
  const [heroVisible, setHeroVisible] = useState(true);

  useEffect(() => {
    heroRotation = { index: heroIndex, at: Date.now() };
  }, [heroIndex]);

  useEffect(() => {
    let swapTimer: number | undefined;
    const rotateTimer = window.setInterval(() => {
      // 先柔和淡出，再换文字淡入，避免内容瞬间跳变
      setHeroVisible(false);
      swapTimer = window.setTimeout(() => {
        setHeroIndex((index) => (index + 1) % heroLines.length);
        setHeroVisible(true);
      }, 340);
    }, HERO_ROTATE_MS);
    return () => {
      window.clearInterval(rotateTimer);
      if (swapTimer) window.clearTimeout(swapTimer);
    };
  }, [heroLines.length]);

    useEffect(() => {
    initTheme();
  }, [initTheme]);

  // 预加载值班表页面 chunk：用户点击底部 tab 前先拉取，避免首入 /duty 时 Suspense 全屏 spinner 闪屏
  useEffect(() => {
    void import('../pages/DutySchedule');
  }, []);

  useEffect(() => {
    const storedBankId = localStorage.getItem(STORAGE_KEY_CURRENT_BANK);
    if (storedBankId && banks.some(b => b.id === storedBankId)) {
      setCurrentBankId(storedBankId);
    } else if (banks.length > 0) {
      setCurrentBankId(banks[0].id);
      localStorage.setItem(STORAGE_KEY_CURRENT_BANK, banks[0].id);
    }
  }, [banks]);

  useEffect(() => {
    const stored = localStorage.getItem('practice-data-global');
    if (stored) {
      try {
        const data = JSON.parse(stored);
        setWrongQuestions(data.wrongQuestions || []);
        setFavoriteQuestions(data.favoriteQuestions || []);
        setCommonQuestions(data.commonQuestions || []);
      } catch {
        setWrongQuestions([]);
        setFavoriteQuestions([]);
        setCommonQuestions([]);
      }
    } else {
      setWrongQuestions([]);
      setFavoriteQuestions([]);
      setCommonQuestions([]);
    }
  }, []);

  const currentBank = banks.find(b => b.id === currentBankId);
  const totalQuestions = banks.reduce((sum, bank) => sum + bank.questions.length, 0);

  const closeBankList = () => {
    setBankListClosing(true);
    setTimeout(() => {
      setIsBankListExpanded(false);
      setBankListClosing(false);
    }, 180);
  };

  const toggleBankList = () => {
    if (isBankListExpanded) {
      closeBankList();
    } else {
      setIsBankListExpanded(true);
    }
  };

  const handleSelectBank = (bankId: string) => {
    setCurrentBankId(bankId);
    localStorage.setItem(STORAGE_KEY_CURRENT_BANK, bankId);
    closeBankList();
  };



  const handleStartPractice = (mode: string) => {
    if (!currentBank || currentBank.questions.length === 0) return;
    if (mode === 'wrong' && wrongQuestions.length === 0) return;
    if (mode === 'favorites' && favoriteQuestions.length === 0) return;
    if (mode === 'common' && commonQuestions.length === 0) return;
    navigate(`/practice/${currentBank.id}/${mode}`);
  };

  const handleStartExam = () => {
    if (!currentBank || currentBank.questions.length === 0) return;
    navigate(`/exam/${currentBank.id}`);
  };

  const isImmersive = themeStyle === 'immersive';
  const preDrillEntry = (
    <Link to="/pre-drill" className="mt-4 flex w-full items-center gap-3 rounded-xl border border-gray-200 bg-white px-4 py-3 text-left shadow-sm transition-colors hover:border-teal-500 dark:border-gray-700 dark:bg-gray-800 dark:hover:border-teal-400">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-teal-100 text-teal-700 dark:bg-teal-950 dark:text-teal-300">
        <svg aria-hidden="true" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M9 7h6M6 10v7h12v-7M12 7v10"/><rect x="3" y="4" width="6" height="6" rx="1"/><rect x="15" y="4" width="6" height="6" rx="1"/><path d="m9 20 3-3 3 3"/></svg>
      </span>
      <span className="flex-1"><span className="block text-sm font-semibold text-gray-800 dark:text-gray-100">预演练</span><span className="block text-xs text-gray-500 dark:text-gray-400">查看水系统架构与模拟设备操作</span></span>
      <span aria-hidden="true" className="text-gray-500 dark:text-gray-400">→</span>
    </Link>
  );

  // ===== 沉浸式布局（区别于经典布局：Hero 大卡 + 统计横幅 + 模式网格 + 浮动导航） =====
  const immersiveView = (
    <>
      <div className="max-w-lg mx-auto px-4 pb-32" style={{ paddingTop: safeArea.top + 12 }}>
        {/* Hero 大卡 */}
        <div className="im-hero">
          <div className="flex items-start justify-between">
            <div className="min-w-0">
              <div className="im-hero-title">学习</div>
              <div className={`im-hero-sub ${heroVisible ? '' : 'im-hero-sub--out'}`}>{heroLines[heroIndex]}</div>
            </div>
            <button onClick={() => setShowAddModal(true)} className="w-9 h-9 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center transition-colors flex-shrink-0">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
            </button>
          </div>
          {currentBank && (
            <div>
              <button
                onClick={() => banks.length > 1 && toggleBankList()}
                className={`im-hero-chip relative z-20 text-left cursor-pointer transition-colors ${banks.length > 1 ? 'hover:bg-white/30' : 'cursor-default'}`}
              >
                <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" /></svg>
                <span className="min-w-0 break-words leading-snug">{currentBank.name}</span>
                <span className="opacity-75 flex-shrink-0">{currentBank.questions.length} 题</span>
                {banks.length > 1 && (
                  <svg className={`w-4 h-4 flex-shrink-0 transition-transform duration-200 ${isBankListExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
                )}
              </button>
              {(isBankListExpanded || bankListClosing) && banks.length > 1 && (
                <div className={`im-bank-panel absolute left-0 right-0 top-full z-20 mt-2 rounded-2xl overflow-hidden shadow-2xl ${bankListClosing ? 'kb-panel-out' : 'kb-panel-in'}`}>
                  {currentBank.description && (
                    <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-700 bg-gray-50/80 dark:bg-gray-700/40">
                      <p className="text-xs text-gray-500 dark:text-gray-300 break-words leading-relaxed">{currentBank.description}</p>
                    </div>
                  )}
                  <div className="flex-1 min-h-0 overflow-y-auto">
                    {banks.map((bank) => (
                      <button key={bank.id} onClick={() => handleSelectBank(bank.id)} className={`w-full px-4 py-3 text-left flex items-center gap-3 transition-colors ${currentBankId === bank.id ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300' : 'hover:bg-gray-50 text-gray-700 dark:hover:bg-gray-700 dark:text-gray-300'}`}>
                        {currentBankId === bank.id && <svg className="w-5 h-5 text-blue-600 dark:text-blue-300 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" /></svg>}
                        <span className="font-medium flex-1 break-words leading-snug">{bank.name}</span>
                        <span className="text-sm text-gray-500 dark:text-gray-400 flex-shrink-0">{bank.questions.length} 题</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {!currentBank && (
            <div className="mt-3">
              <button onClick={() => setShowAddModal(true)} className="im-hero-chip cursor-pointer hover:bg-white/30 transition-colors">
                <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
                <span>添加题库</span>
              </button>
            </div>
          )}
        </div>

        {isBankListExpanded && (
          <div className="fixed inset-0 z-10" onClick={closeBankList} />
        )}

        {/* 统计横幅 */}
        <div className="grid grid-cols-3 gap-3 mt-4">
          <div className="im-stat-card">
            <div className="im-stat-value text-blue-600 dark:text-blue-400">{totalQuestions}</div>
            <div className="text-xs text-gray-500 mt-1 dark:text-gray-400">总题数</div>
          </div>
          <div className="im-stat-card">
            <div className="im-stat-value text-red-600 dark:text-red-400">{wrongQuestions.length}</div>
            <div className="text-xs text-gray-500 mt-1 dark:text-gray-400">错题数</div>
          </div>
          <div className="im-stat-card">
            <div className="im-stat-value text-yellow-700 dark:text-yellow-400">{commonQuestions.length}</div>
            <div className="text-xs text-gray-500 mt-1 dark:text-gray-400">收藏数</div>
          </div>
        </div>

        {/* 模式网格 */}
        {currentBank && (
          <div className="grid grid-cols-2 gap-3 mt-4">
            <button onClick={() => handleStartPractice('sequential')} disabled={currentBank.questions.length === 0} className="im-mode-card disabled:opacity-50 disabled:cursor-not-allowed text-left">
              <div className="im-mode-icon bg-blue-500">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" /></svg>
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-gray-800 dark:text-gray-100">顺序练题</div>
                <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">按顺序练习全部题目</div>
              </div>
            </button>
            <button onClick={handleStartExam} disabled={currentBank.questions.length === 0} className="im-mode-card disabled:opacity-50 disabled:cursor-not-allowed text-left">
              <div className="im-mode-icon bg-orange-500">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-gray-800 dark:text-gray-100">模拟考试</div>
                <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">限时作答，检验水平</div>
              </div>
            </button>
            <button onClick={() => handleStartPractice('wrong')} disabled={currentBank.questions.length === 0 || wrongQuestions.length === 0} className="im-mode-card disabled:opacity-50 disabled:cursor-not-allowed text-left">
              <div className="im-mode-icon bg-green-500">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-gray-800 dark:text-gray-100">练易错题</div>
                <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{wrongQuestions.length > 0 ? `${wrongQuestions.length} 道错题待巩固` : '暂无错题'}</div>
              </div>
            </button>
            <button onClick={() => handleStartPractice('view')} disabled={currentBank.questions.length === 0} className="im-mode-card disabled:opacity-50 disabled:cursor-not-allowed text-left">
              <div className="im-mode-icon bg-blue-400">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-gray-800 dark:text-gray-100">看题模式</div>
                <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">浏览题目与参考答案</div>
              </div>
            </button>
            <button onClick={() => handleStartPractice('common')} disabled={commonQuestions.length === 0} className="im-mode-card col-span-2 disabled:opacity-50 disabled:cursor-not-allowed text-left">
              <div className="im-mode-icon bg-yellow-500">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" /></svg>
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-gray-800 dark:text-gray-100">收藏</div>
                <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{commonQuestions.length > 0 ? `${commonQuestions.length} 道收藏题目` : '暂无收藏'}</div>
              </div>
              {commonQuestions.length > 0 && <span className="px-2 py-0.5 text-xs rounded-full bg-yellow-100 text-yellow-700 dark:bg-yellow-900/50 dark:text-yellow-300 flex-shrink-0">{commonQuestions.length > 99 ? '99+' : commonQuestions.length}</span>}
            </button>
          </div>
        )}
        {preDrillEntry}
      </div>

      {/* 底部导航（沉浸式由 CSS 呈现为浮动胶囊） */}
      <nav className="fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 shadow-lg dark:bg-gray-800 dark:border-gray-700" style={{ paddingBottom: safeArea.bottom }}>
        <div className="max-w-lg mx-auto flex justify-around py-0.5">
          <button className="flex flex-col items-center py-1 px-4 text-blue-600 dark:text-blue-400">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" /></svg>
            <span className="text-xs mt-0.5 font-medium">首页</span>
          </button>
          <button onClick={() => navigate('/duty')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
            <span className="text-xs mt-0.5">值班表</span>
          </button>
          {isAdmin && (
            <button onClick={() => navigate('/duty-approvals')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              <span className="text-xs mt-0.5">审批</span>
            </button>
          )}
          <button onClick={() => navigate('/placeholder')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" /></svg>
            <span className="text-xs mt-0.5">知识库</span>
          </button>
          <button onClick={() => navigate('/profile')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
            <span className="text-xs mt-0.5">我的</span>
          </button>
        </div>
      </nav>
    </>
  );

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 safe-header">
      {isImmersive ? immersiveView : (
        <>
      <header
        className="fixed top-0 left-0 right-0 z-50 bg-gradient-to-r from-blue-500 to-blue-600 text-white shadow-lg dark:from-blue-700 dark:to-blue-800 transition-colors"
        style={{ paddingTop: safeArea.top }}
      >
        <div className="relative max-w-lg mx-auto px-4 h-9 flex items-center justify-between">
          <div className="w-8 h-8" />
          <h1 className="absolute left-1/2 -translate-x-1/2 text-base font-semibold pointer-events-none">学习</h1>
          <button onClick={() => setShowAddModal(true)} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white/10 transition-colors">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
          </button>
        </div>
      </header>

      <div
        className="max-w-lg mx-auto px-4 py-4 pb-24"
        style={{ paddingTop: safeArea.contentTop }}
      >
        {currentBank && (
          <div className="bg-white rounded-2xl shadow-md mb-6 border border-gray-100 relative dark:bg-gray-800 dark:border-gray-700">
            <div className="p-4 cursor-pointer" onClick={() => banks.length > 1 && setIsBankListExpanded(!isBankListExpanded)}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <h3 className="text-base font-bold text-gray-800 dark:text-white truncate">{currentBank.name}</h3>
                  {currentBank.description && <p className="text-xs text-gray-500 mt-1 dark:text-gray-400 break-words">{currentBank.description}</p>}
                </div>
                <div className="flex flex-col items-center gap-1 flex-shrink-0 -mt-2">
                  {isBuiltInBank(currentBank.id) && <span className="px-2 py-0.5 bg-blue-100 text-blue-600 text-xs rounded-full dark:bg-blue-900 dark:text-blue-300">内置</span>}
                  {banks.length > 1 && <svg className={`w-5 h-5 text-gray-500 dark:text-gray-400 transition-transform duration-200 ${isBankListExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>}
                </div>
              </div>
            </div>
            {isBankListExpanded && banks.length > 1 && (
              <div className="absolute left-0 right-0 top-full mt-1 max-h-60 overflow-y-auto bg-white dark:bg-gray-800 border border-gray-100 dark:border-gray-700 shadow-lg z-10 rounded-2xl" onWheel={(e) => e.stopPropagation()}>
                {banks.map((bank) => (
                  <button key={bank.id} onClick={() => handleSelectBank(bank.id)} className={`w-full px-4 py-3 text-left flex items-center gap-3 transition-colors ${currentBankId === bank.id ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300' : 'hover:bg-gray-50 text-gray-700 dark:hover:bg-gray-700 dark:text-gray-300'}`}>
                    {currentBankId === bank.id && <svg className="w-5 h-5 text-blue-600 dark:text-blue-300 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" /></svg>}
                    <span className="font-medium flex-1 truncate">{bank.name}</span>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <span className="text-sm text-gray-500 dark:text-gray-400">{bank.questions.length} 题</span>
                      {isBuiltInBank(bank.id) && <span className="px-1.5 py-0.5 bg-blue-100 text-blue-600 text-xs rounded dark:bg-blue-900 dark:text-blue-300">内置</span>}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {!currentBank && banks.length === 0 && (
          <div className="bg-white rounded-2xl shadow-md p-6 mb-6 text-center border border-gray-100 dark:bg-gray-800 dark:border-gray-700">
            <svg className="w-12 h-12 mx-auto text-gray-300 mb-3 dark:text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" /></svg>
            <p className="text-gray-500 mb-3 dark:text-gray-400">暂无题库</p>
            <button onClick={() => setShowAddModal(true)} className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors dark:bg-blue-600 dark:hover:bg-blue-700">添加题库</button>
          </div>
        )}

        {currentBank && (
          <div className="relative flex items-center justify-center py-8">
            <button onClick={() => handleStartPractice('sequential')} disabled={currentBank.questions.length === 0} className="w-32 h-32 bg-gradient-to-br from-blue-500 to-blue-600 text-white rounded-full shadow-lg flex flex-col items-center justify-center hover:from-blue-600 hover:to-blue-700 transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed dark:from-blue-600 dark:to-blue-700 dark:hover:from-blue-700 dark:hover:to-blue-800">
              <svg className="w-8 h-8 mb-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" /></svg>
              <span className="text-sm font-medium">顺序练题</span>
              <span className="text-xs opacity-80">当前题库</span>
            </button>

            <div className="absolute left-0 top-1/2 -translate-y-1/2 flex flex-col gap-4">
              <button onClick={handleStartExam} disabled={currentBank.questions.length === 0} className="flex flex-col items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed relative">
                <div className="w-12 h-12 bg-orange-500 hover:bg-orange-600 text-white rounded-full shadow-md flex items-center justify-center transition-colors dark:bg-orange-600 dark:hover:bg-orange-700">
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                </div>
                <span className="text-xs text-gray-600 dark:text-gray-400">模拟考试</span>
              </button>
              <button onClick={() => handleStartPractice('wrong')} className="flex flex-col items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed relative">
                <div className="w-12 h-12 bg-green-500 hover:bg-green-600 text-white rounded-full shadow-md flex items-center justify-center transition-colors dark:bg-green-600 dark:hover:bg-green-700">
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
                </div>
                <span className="text-xs text-gray-600 dark:text-gray-400">练易错题</span>
                {wrongQuestions.length > 0 && <span className="absolute -top-1 right-0 bg-red-500 text-white text-xs w-5 h-5 rounded-full flex items-center justify-center">{wrongQuestions.length > 99 ? '99+' : wrongQuestions.length}</span>}
              </button>
            </div>

            <div className="absolute right-0 top-1/2 -translate-y-1/2 flex flex-col gap-4">
              <button onClick={() => handleStartPractice('view')} disabled={currentBank.questions.length === 0} className="flex flex-col items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed relative">
                <div className="w-12 h-12 bg-blue-500 hover:bg-blue-600 text-white rounded-full shadow-md flex items-center justify-center transition-colors dark:bg-blue-600 dark:hover:bg-blue-700">
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
                </div>
                <span className="text-xs text-gray-600 dark:text-gray-400">看题模式</span>
              </button>
              <button onClick={() => handleStartPractice('common')} className="flex flex-col items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed relative">
                <div className="w-12 h-12 bg-yellow-500 hover:bg-yellow-600 text-white rounded-full shadow-md flex items-center justify-center transition-colors dark:bg-yellow-600 dark:hover:bg-yellow-700">
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" /></svg>
                </div>
                <span className="text-xs text-gray-600 dark:text-gray-400">收藏</span>
                {commonQuestions.length > 0 && <span className="absolute -top-1 right-0 bg-yellow-500 text-white text-xs w-5 h-5 rounded-full flex items-center justify-center">{commonQuestions.length > 99 ? '99+' : commonQuestions.length}</span>}
              </button>
            </div>
          </div>
        )}

        {preDrillEntry}

        <div className="mt-8 grid grid-cols-3 gap-3">
          <div className="bg-white rounded-xl p-3 text-center shadow-sm dark:bg-gray-800">
            <div className="text-2xl font-bold text-blue-600 dark:text-blue-400">{totalQuestions}</div>
            <div className="text-xs text-gray-500 dark:text-gray-400">总题数</div>
          </div>
          <div className="bg-white rounded-xl p-3 text-center shadow-sm dark:bg-gray-800">
            <div className="text-2xl font-bold text-red-600 dark:text-red-400">{wrongQuestions.length}</div>
            <div className="text-xs text-gray-500 dark:text-gray-400">错题数</div>
          </div>
          <div className="bg-white rounded-xl p-3 text-center shadow-sm dark:bg-gray-800">
            <div className="text-2xl font-bold text-yellow-700 dark:text-yellow-400">{commonQuestions.length}</div>
            <div className="text-xs text-gray-500 dark:text-gray-400">收藏数</div>
          </div>
        </div>
      </div>

      <nav
        className="fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 shadow-lg dark:bg-gray-800 dark:border-gray-700"
        style={{ paddingBottom: safeArea.bottom }}
      >
        <div className="max-w-lg mx-auto flex justify-around py-0.5">
          <button className="flex flex-col items-center py-1 px-4 text-blue-600 dark:text-blue-400">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" /></svg>
            <span className="text-xs mt-0.5 font-medium">首页</span>
          </button>
          <button onClick={() => navigate('/duty')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
            <span className="text-xs mt-0.5">值班表</span>
          </button>
          {isAdmin && (
            <button onClick={() => navigate('/duty-approvals')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              <span className="text-xs mt-0.5">审批</span>
            </button>
          )}
          <button onClick={() => navigate('/placeholder')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" /></svg>
            <span className="text-xs mt-0.5">知识库</span>
          </button>
          <button onClick={() => navigate('/profile')} className="flex flex-col items-center py-1 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
            <span className="text-xs mt-0.5">我的</span>
          </button>
        </div>
      </nav>
        </>
      )}

      <Modal open={showAddModal} onClose={() => setShowAddModal(false)} className="rounded-2xl p-5 w-full max-w-sm">
            <h2 className="text-lg font-semibold mb-4 dark:text-white">添加题库</h2>
            <div className="space-y-3">
              <button onClick={() => { setShowAddModal(false); navigate('/import'); }} className="w-full flex items-center gap-3 p-4 rounded-xl border-2 border-gray-200 hover:border-blue-500 hover:bg-blue-50 transition-all dark:border-gray-700 dark:hover:border-blue-400 dark:hover:bg-blue-900/30">
                <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center dark:bg-green-900">
                  <svg className="w-5 h-5 text-green-700 dark:text-green-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" /></svg>
                </div>
                <div className="text-left">
                  <div className="font-medium text-gray-800 dark:text-white">导入题库</div>
                  <div className="text-sm text-gray-500 dark:text-gray-400">从 JSON 文件导入题库</div>
                </div>
              </button>
              <button onClick={() => { setShowAddModal(false); navigate('/download-banks'); }} className="w-full flex items-center gap-3 p-4 rounded-xl border-2 border-gray-200 hover:border-purple-500 hover:bg-purple-50 transition-all dark:border-gray-700 dark:hover:border-purple-400 dark:hover:bg-purple-900/30">
                <div className="w-10 h-10 bg-purple-100 rounded-full flex items-center justify-center dark:bg-purple-900">
                  <svg className="w-5 h-5 text-purple-600 dark:text-purple-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
                </div>
                <div className="text-left">
                  <div className="font-medium text-gray-800 dark:text-white">下载题库</div>
                  <div className="text-sm text-gray-500 dark:text-gray-400">从 Gitee 获取更多题库资源</div>
                </div>
              </button>
            </div>
            <div className="flex justify-end mt-5">
              <button onClick={() => setShowAddModal(false)} className="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded-lg transition-colors dark:text-gray-400 dark:hover:bg-gray-700">取消</button>
            </div>
      </Modal>


    </div>
  );
};

export default Home;
