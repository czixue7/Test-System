import type { Question, UserAnswer } from '../types';
import { isEmptyAnswer } from './answerUtils';

export function collectWrongQuestions(questions: Question[], answers: UserAnswer[]): Question[] {
  const wrong: Question[] = [];
  let byId: Map<string, Question> | undefined;
  for (const answer of answers) {
    if (answer.isCorrect === 2 || isEmptyAnswer(answer.answer) || answer.questionId === undefined) continue;
    if (!byId) {
      byId = new Map();
      // 保留原先 find 对重复 ID 取第一题的行为。
      for (const q of questions) {
        if (!byId.has(q.id)) byId.set(q.id, q);
      }
    }
    const question = byId.get(answer.questionId);
    if (question) wrong.push(question);
  }
  return wrong;
}

export function mergeWrongQuestions(existing: Question[], incoming: Question[]): Question[] {
  const merged = [...existing];
  const seen = new Set(existing.map(q => q.id));
  for (const q of incoming) {
    if (seen.has(q.id)) continue;
    seen.add(q.id);
    merged.push(q);
  }
  return merged;
}
