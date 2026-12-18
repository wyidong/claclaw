// MCP 的 elicitation（MCP 服务器在工具执行中途要用户确认 / 填几项）：转成网页上的确认条或选择题，答案原路交回 MCP 服务器。
// 全程不经过模型——模型看不到、也代答不了。
// 表单只支持 MCP 规定的扁平 schema：boolean、enum（单选）、string / number / integer（自己填）、元素是 enum 的 array（多选）。

const YES = '是', NO = '否';

// schema → 字段列表。questions 为空 = 只要确认（没有字段，或者全是 boolean：点「允许」就是 true）
export function elicitForm(schema) {
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const fields = Object.entries(props).slice(0, 20).map(([key, p]) => {
    p = p && typeof p === 'object' ? p : {};
    const label = String(p.title || p.description || key).slice(0, 200);
    const opts = list => list.map(o => ({ label: String(o.title ?? o.const ?? o).slice(0, 200), value: o.const ?? o }));
    let type = p.type, options = null, multi = false;
    if (Array.isArray(p.enum)) options = p.enum.map((v, i) => ({ label: String(p.enumNames?.[i] ?? v).slice(0, 200), value: v }));
    else if (Array.isArray(p.oneOf)) options = opts(p.oneOf);
    else if (type === 'array' && p.items) {
      multi = true;
      if (Array.isArray(p.items.enum)) options = p.items.enum.map(v => ({ label: String(v).slice(0, 200), value: v }));
      else if (Array.isArray(p.items.anyOf || p.items.oneOf)) options = opts(p.items.anyOf || p.items.oneOf);
    } else if (type === 'boolean') options = [{ label: YES, value: true }, { label: NO, value: false }];
    return { key, label, type, options, multi, required: required.has(key), hint: p.title && p.description ? String(p.description).slice(0, 300) : '' };
  });
  const confirmOnly = fields.every(f => f.type === 'boolean');
  // 问题文字要唯一（网页按问题文字回答案）
  const seen = new Set();
  for (const f of fields) { let q = f.label; for (let n = 2; seen.has(q); n++) q = f.label + ' (' + n + ')'; seen.add(q); f.question = q; }
  return { fields, confirmOnly };
}

// 给网页选择题用的题目（和 AskUserQuestion 一样的格式；没有选项的 = 只有「自己填」）
export function elicitQuestions(form) {
  return form.fields.map(f => ({
    question: f.question, header: f.required ? '' : '可不填', multiSelect: f.multi,
    options: (f.options || []).map(o => ({ label: o.label, description: '' })),
    optional: !f.required,
  }));
}

// 用户的回答 → 交给 MCP 服务器的 content；不合规（必填没填、数字不是数字）返回 null
export function elicitContent(form, decision, answers) {
  const content = {};
  if (decision === 'allow') {   // 只要确认：boolean 字段都算 true
    for (const f of form.fields) if (f.type === 'boolean') content[f.key] = true;
    return content;
  }
  for (const f of form.fields) {
    const a = answers && typeof answers[f.question] === 'string' ? answers[f.question].trim() : '';
    if (!a) { if (f.required) return null; continue; }
    if (f.multi) {
      const picked = a.split(', ').map(s => (f.options || []).find(o => o.label === s)).filter(Boolean).map(o => o.value);
      if (!picked.length) return null;
      content[f.key] = picked;
    } else if (f.options) {
      const o = f.options.find(o => o.label === a);
      if (o) content[f.key] = o.value;
      else if (f.type === 'string') content[f.key] = a.slice(0, 2000);
      else return null;
    } else if (f.type === 'number' || f.type === 'integer') {
      const n = Number(a);
      if (!Number.isFinite(n) || (f.type === 'integer' && !Number.isInteger(n))) return null;
      content[f.key] = n;
    } else content[f.key] = a.slice(0, 2000);
  }
  return content;
}
