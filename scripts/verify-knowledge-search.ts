// Run with node --import tsx scripts/verify-knowledge-search.ts. No external services.
import assert from 'node:assert/strict';
import { readModelResponse } from '../src/utils/modelResponse';

Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
} });
Object.defineProperty(globalThis, 'window', { value: new EventTarget() });
const { useKnowledgeStore } = await import('../src/store/knowledgeStore');
const { useQuestionBankStore } = await import('../src/store/questionBankStore');
const { buildKnowledgePrompt, searchKnowledgeAI } = await import('../src/utils/knowledgeAI');

const now = new Date().toISOString();
useKnowledgeStore.setState({ items: [{
  id: 'n', title: '检修', category: '运维', createdAt: now, updatedAt: now,
  content: '无关段落'.repeat(8000) + 'UPS 后备时间为 88 分钟',
}] });
useQuestionBankStore.setState({ banks: [{
  id: 'b', name: '测试', createdAt: now, updatedAt: now, questions: [{
    id: 'q', question: 'UPS 的英文全称？', type: 'single-choice', score: 1, category: '', difficulty: 'easy',
    options: [{ id: 'A', content: 'Uninterruptible Power Supply' }], correctAnswer: 'A',
    explanation: '说明'.repeat(1800) + '末尾关键词 ZX998',
  }],
}] });
const history = [
  { role: 'user', content: 'UPS', source: 'knowledge' },
  { role: 'assistant', content: '历史回答A1', source: 'knowledge' },
  { role: 'user', content: '问题', source: 'knowledge' },
  { role: 'assistant', content: '解答失败：服务异常', source: 'knowledge' },
] as const;
const prompt = buildKnowledgePrompt('后备时间呢', 'knowledge', 'UPS 总结'.repeat(8000), [...history]);
assert.match(prompt, /历史回答A1/);
assert.match(prompt, /88 分钟/);
assert.doesNotMatch(prompt, /解答失败|Power Supply/);
assert.ok(prompt.length < 11300);
const bank = buildKnowledgePrompt('UPS', 'questionBank', undefined, [...history]);
assert.match(bank, /A\. Uninterruptible Power Supply\n答案：A/);
assert.doesNotMatch(bank, /历史回答A1|88 分钟/);
assert.match(buildKnowledgePrompt('ZX998', 'questionBank'), /末尾关键词/);
assert.doesNotMatch(buildKnowledgePrompt('UPS', 'ai', '私有总结', [...history]), /私有总结|历史回答A1|88 分钟|Power Supply/);

const events = [
  ': heartbeat', 'event: message', 'data: {"choices":[{"delta":{"reasoning_content":"私有推理"}}]}',
  'data: {"choices":[{"delta":{"content":[{"type":"text","text":"答案"}]}}]}',
  'data:{"choices":[{"delta":{"content":"正常"}}]}', 'data: [DONE]',
].join('\r\n\r\n');
const bytes = new TextEncoder().encode(events);
const stream = new ReadableStream({ start(controller) {
  for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
  controller.close();
} });
const chunks: string[] = [];
assert.equal(await readModelResponse(new Response(stream), text => chunks.push(text)), '答案正常');
assert.deepEqual(chunks, ['答案', '正常']);
assert.equal(await readModelResponse(new Response('data: {"choices":[{"delta":{"content":"末行"}}]}')), '末行');
assert.equal(await readModelResponse(new Response(
  '{"message":{"content":"逐"}}\n{"message":{"content":"行"}}',
  { headers: { 'Content-Type': 'application/x-ndjson' } },
)), '逐行');
await assert.rejects(readModelResponse(new Response('context length', { status: 503 })), /暂时不可用/);
await assert.rejects(readModelResponse(new Response('data: {bad}')), /格式异常/);
await assert.rejects(readModelResponse(Response.json({ choices: [] })), /有效正文/);
await assert.rejects(readModelResponse(new Response('secret', { status: 429 })), error =>
  error instanceof Error && /频繁/.test(error.message) && !error.message.includes('secret'));
await assert.rejects(readModelResponse(Response.json({ choices: [{ finish_reason: 'length' }] })), /上限/);

const profile = { apiKey: 'dummy', apiModel: 'chosen', apiEndpoint: 'https://model.test/chat' };
const calls: { stream?: boolean; messages: {content: string}[] }[] = [];
globalThis.fetch = async (url, init) => {
  assert.equal(url, profile.apiEndpoint);
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer dummy');
  const body = JSON.parse(String(init?.body));
  assert.equal(body.model, 'chosen');
  calls.push(body);
  if (calls.length === 1) return new Response('context_length_exceeded', { status: 400 });
  if (calls.length === 2) return new Response('streaming is not supported', { status: 400 });
  if (calls.length === 3) return Response.json({ choices: [{ message: { content: [{type:'text', text:'完成'}] } }] });
  return new Response('data: {"choices":[{"delta":{"content":"部分"}}]}\n\ndata: {"error":{"code":"context_length_exceeded"}}');
};
assert.equal(await searchKnowledgeAI('UPS', 'combined', () => {}, undefined, [], profile), '完成');
assert.deepEqual(calls.map(c => !!c.stream), [true, true, false]);
assert.ok(calls[1].messages[0].content.length < calls[0].messages[0].content.length);
let partial = '';
await assert.rejects(searchKnowledgeAI('UPS', 'ai', text => { partial += text; }, undefined, [], profile), /上下文/);
assert.equal(partial, '部分');
assert.equal(calls.length, 4);
console.log('Knowledge search, model selection, decoding and retry checks passed.');
