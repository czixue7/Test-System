import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Question } from '../types';
import { useChatStore, type ChatMessage } from '../store/chatStore';
import { useSettingsStore } from '../store/settingsStore';
import { questionFullText, searchKnowledgeAI } from '../utils/knowledgeAI';

import Modal from './Modal';
import SafeMarkdownView from './SafeMarkdownView';

const AIProfileSettings = React.lazy(() => import('./AIProfileSettings'));

type Turn = Pick<ChatMessage, 'role' | 'content' | 'source'>;
type Props = {
  question: Question;
  answer?: string | string[];
  initial?: string;
  onExplain?: (text: string) => void;
};

export default function QuestionAnalysis({ question, answer, initial, onExplain }: Props) {
  const profiles = useSettingsStore(s => s.aiProfiles);
  const activeId = useSettingsStore(s => s.activeAIProfileId);
  const [preferred] = useState(() => {
    try { return localStorage.getItem('knowledge-search-profile'); } catch { return null; }
  });
  const profile = profiles.find(p => p.id === preferred) ?? profiles.find(p => p.id === activeId) ?? profiles[0];
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const context = questionFullText(question) + '\n我的作答：' + ((Array.isArray(answer) ? answer.join('、') : answer) || '未作答');
  const [turns, setTurns] = useState<Turn[]>(() => initial ? [
    { role: 'user', content: context, source: 'ai' },
    { role: 'assistant', content: initial, source: 'ai' },
  ] : []);
  const explained = turns.length > 0;
  const ask = async () => {
    if (busy || (explained && !input.trim())) return;
    if (!profile) { setAdding(true); return; }
    const task = explained ? input.trim() : '请简明解释参考答案的依据、我的作答与参考答案的差异及易错点。只分析题目，不改变分数。';
    setBusy(true);
    setError('');
    try {
      const content = await searchKnowledgeAI(context + '\n\n' + task, 'ai', () => {}, undefined, turns, profile);
      setTurns([...turns, {role: 'user', content: explained ? task : context, source: 'ai'},
        {role: 'assistant', content, source: 'ai'}]);
      if (!explained) onExplain?.(content);
      setAsking(false);
      setInput('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '解析暂时不可用，请重试');
    } finally {
      setBusy(false);
    }
  };
  const openChat = () => {
    const chat = useChatStore.getState();
    chat.createConversation('题目解析 · ' + (question.question || question.content || '').slice(0, 24));
    turns.forEach(turn => chat.addMessage(turn));
  };
  return (
    <div className="mt-3 space-y-2">
      {explained ? <div className="space-y-2 whitespace-normal">
        <strong className="text-blue-700 dark:text-blue-300">AI 解析</strong>
        {turns.slice(1).map((turn, i) => turn.role === 'user'
          ? <div key={i} className="font-medium">追问 · {turn.content}</div>
          : <SafeMarkdownView key={i} content={turn.content} />)}
      </div> : <p className="grading-card-label text-xs">
        {profile ? '点击 AI 解析，用「' + profile.name + '」讲解答题思路和易错点，不影响得分。' : '添加模型后可使用 AI 解析，了解答题思路和易错点。'}
      </p>}
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-300">{error}</p>}
      {asking && <textarea rows={2} autoFocus disabled={busy} value={input} onChange={e => setInput(e.target.value)}
        placeholder="还有哪里不明白？" aria-label="追问内容"
        className="block w-full rounded-xl border border-blue-300 bg-white p-3 text-sm outline-none focus:ring-2 focus:ring-blue-400 dark:border-gray-600 dark:bg-gray-900" />}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy || (asking && !input.trim())}
          onClick={() => explained && !asking ? setAsking(true) : void ask()}
          className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-60">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"><path d="M10 4l2.5 6.5L19 13l-6.5 2.5L10 22l-2.5-6.5L1 13l6.5-2.5zM19 1v7M15.5 4.5h7"/></svg>
          {busy ? '生成中…' : asking ? '发送' : explained ? '追问' : 'AI 解析'}
        </button>
        {asking && !busy && <button type="button" className="px-2 py-2" onClick={() => setAsking(false)}>取消</button>}
        {explained && !busy && <Link to="/placeholder" onClick={openChat}
          className="rounded-lg px-2 py-2 text-sm font-medium text-blue-700 dark:text-blue-300">在知识库新建对话 →</Link>}
      </div>
      {adding && <Modal open onClose={() => setAdding(false)} className="w-full max-w-lg max-h-[85dvh] overflow-y-auto rounded-2xl p-3">
        <React.Suspense fallback={<p>正在加载模型配置…</p>}><AIProfileSettings onFinishAdd={() => setAdding(false)} /></React.Suspense>
      </Modal>}
    </div>
  );
}
