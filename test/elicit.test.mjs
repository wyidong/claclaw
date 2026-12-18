// elicit.mjs：MCP elicitation 的表单 → 网页确认条 / 选择题 → 交回服务器的 content
import test from 'node:test';
import assert from 'node:assert/strict';
import { elicitForm, elicitQuestions, elicitContent } from '../src/elicit.mjs';

test('只有 boolean（或没有字段）：只要确认，点确认 = true', () => {
  const f = elicitForm({ type: 'object', properties: { confirm: { type: 'boolean', title: '确认提交' } }, required: ['confirm'] });
  assert.equal(f.confirmOnly, true);
  assert.deepEqual(elicitContent(f, 'allow'), { confirm: true });
  const empty = elicitForm(undefined);
  assert.equal(empty.confirmOnly, true);
  assert.deepEqual(elicitContent(empty, 'allow'), {});
});

test('单选、多选、数字、文字：按题目文字回答，换回字段值', () => {
  const f = elicitForm({
    type: 'object',
    properties: {
      store: { type: 'string', title: '门店', oneOf: [{ const: 's1', title: '一店' }, { const: 's2', title: '二店' }] },
      tags: { type: 'array', title: '标签', items: { enum: ['a', 'b', 'c'] } },
      qty: { type: 'integer', title: '数量' },
      note: { type: 'string', title: '备注' },
      urgent: { type: 'boolean', title: '加急' },
    },
    required: ['store', 'qty'],
  });
  assert.equal(f.confirmOnly, false);
  const qs = elicitQuestions(f);
  assert.deepEqual(qs.map(q => q.question), ['门店', '标签', '数量', '备注', '加急']);
  assert.deepEqual(qs[0].options.map(o => o.label), ['一店', '二店']);
  assert.equal(qs[1].multiSelect, true);
  assert.equal(qs[2].options.length, 0);   // 没有选项 = 自己填
  assert.equal(qs[3].optional, true);
  assert.deepEqual(elicitContent(f, 'answer', { 门店: '二店', 标签: 'a, c', 数量: '3', 加急: '否' }),
    { store: 's2', tags: ['a', 'c'], qty: 3, urgent: false });
  assert.equal(elicitContent(f, 'answer', { 门店: '二店' }), null, '必填的数量没填');
  assert.equal(elicitContent(f, 'answer', { 门店: '二店', 数量: '2.5' }), null, 'integer 不收小数');
  assert.equal(elicitContent(f, 'answer', { 门店: '三店', 数量: '1' }).store, '三店', 'string 的单选也收自己填的');
});

test('题目文字重复时加序号，保证能按题目对回去', () => {
  const f = elicitForm({ properties: { a: { type: 'string', title: '名字' }, b: { type: 'string', title: '名字' } } });
  assert.deepEqual(elicitQuestions(f).map(q => q.question), ['名字', '名字 (2)']);
  assert.deepEqual(elicitContent(f, 'answer', { 名字: 'x', '名字 (2)': 'y' }), { a: 'x', b: 'y' });
});
