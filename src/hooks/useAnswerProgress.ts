import { useLayoutEffect, useRef } from 'react';
import { useExamStore, type SavedProgress } from '../store/examStore';
import type { QuestionBank, Question } from '../types';
import { cacheStoreValue, getStoreValue, setStoreValue } from '../utils/tauriStore';
import { isTauri } from '../utils/env';
import { useToast } from './useToast';

// Avoid copying a whole bank (including base64 images) on every keystroke.
type Draft = Omit<SavedProgress, 'questions'> & { ids: string[]; extra: Question[] };
const keyFor = (bankId: string, practice?: string) =>
  'exam-progress:' + (practice ? 'practice:' + practice : 'exam') + ':' + bankId;

export async function loadAnswerProgress(bank: QuestionBank, practice?: string): Promise<SavedProgress | null> {
  const draft = await getStoreValue<Draft | null | undefined>(keyFor(bank.id, practice), undefined);
  if (draft === undefined) {
    // The old single slot is read only until this scope has a draft or a completion marker.
    const old = await getStoreValue<SavedProgress | null>('exam-progress', null);
    if (old?.bankId !== bank.id || old.mode !== (practice ? 'practice' : 'exam') ||
        old.practiceMode !== practice || !old.questions?.length) return null;
    return { ...old, currentIndex: Math.max(0, Math.min(old.currentIndex || 0, old.questions.length - 1)) };
  }
  if (!draft?.ids?.length || draft.bankId !== bank.id || !Array.isArray(draft.answers) || !Array.isArray(draft.results)) return null;
  const { ids, extra, ...saved } = draft;
  const byId = new Map([...bank.questions, ...extra].map(q => [q.id, q]));
  const questions = ids.map(id => byId.get(id)).filter((q): q is Question => !!q);
  if (!questions.length) return null;
  const index = questions.findIndex(q => q.id === ids[saved.currentIndex]);
  return { ...saved, questions, currentIndex: index >= 0 ? index : Math.min(saved.currentIndex, questions.length - 1) };
}

/** Subscribe synchronously so the last edit is durable even before React renders. */
export function useAnswerProgress(bank: QuestionBank | undefined, practice: string | undefined, started: number) {
  const stopped = useRef(false);
  const { showError } = useToast();
  const key = keyFor(bank?.id || '', practice);
  useLayoutEffect(() => {
    const initial = useExamStore.getState().examState;
    if (!started || !bank || initial?.bankId !== bank.id || !initial.questions.length) return;
    stopped.current = false;
    const ids = initial.questions.map(q => q.id);
    const bankIds = new Set(bank.questions.map(q => q.id));
    const extra = initial.questions.filter(q => !bankIds.has(q.id));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let warned = false;
    const save = (flush: boolean) => {
      clearTimeout(timer);
      const state = useExamStore.getState().examState;
      if (stopped.current || state?.questions !== initial.questions) return;
      const draft: Draft = {
        mode: practice ? 'practice' : 'exam', practiceMode: practice, bankId: bank.id, bankName: bank.name,
        ids, extra, currentIndex: state.currentIndex, startTime: state.startTime,
        elapsedTime: Math.max(0, Math.floor((Date.now() - started) / 1000)), savedAt: Date.now(),
        answers: [...state.answers], results: practice ? [...state.results] : [],
      };
      // Don't persist partial grading as an already-submitted exam.
      const cached = cacheStoreValue(key, draft);
      if (isTauri()) {
        if (flush || !cached) void setStoreValue(key, draft);
        else timer = setTimeout(() => save(true), 600);
      } else if (!cached && !warned) {
        warned = true;
        showError('本地空间不足，答题进度未能保存');
      }
    };
    const unsubscribe = useExamStore.subscribe(() => save(false));
    const flush = () => save(true);
    const onVisibility = () => { if (document.hidden) flush(); };
    const tick = window.setInterval(flush, 15000);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      unsubscribe();
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, [bank, practice, key, started, showError]);

  return () => {
    stopped.current = true;
    return setStoreValue(key, null);
  };
}
