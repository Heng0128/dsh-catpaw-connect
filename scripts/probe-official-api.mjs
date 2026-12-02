/**
 * 最小验证：客户端凭据能否用于官方 LongCat OpenAI 兼容端点。
 * 只打印状态码与非敏感摘要，绝不输出 token。
 */
import fs from 'node:fs';

const authPath = process.argv[2] ?? `${process.env.USERPROFILE}/.meituan-catpaw/auth.json`;
const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
const token = auth?.accessToken ?? '';
const base = 'https://api.longcat.chat/openai/v1';

async function show(label, res) {
  const text = await res.text();
  console.log(`\n[${label}] HTTP ${res.status} ${res.statusText}`);
  console.log(text.slice(0, 400));
}

// 1) 模型列表（最轻的鉴权探测）
{
  const res = await fetch(`${base}/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  await show('GET /models (client token)', res);
}

// 2) 若列表通过，试一次带 tools 的最小补全
try {
  const list = await (await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const ids = Array.isArray(list?.data) ? list.data.map((d) => d.id).slice(0, 5) : [];
  console.log('\nmodel ids sample:', ids.join(', ') || '(none)');
  if (ids.length === 0) {
    console.log('no models -> skip chat probe');
    process.exit(0);
  }
  const body = {
    model: ids[0],
    messages: [{ role: 'user', content: '调用 get_time 工具获取当前时间，不要解释。' }],
    max_tokens: 200,
    stream: false,
    thinking: { type: 'disabled' },
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_time',
          description: '返回当前时间',
          parameters: { type: 'object', properties: {}, required: [] },
        },
      },
    ],
  };
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  console.log(`\n[POST /chat/completions tools] HTTP ${res.status}`);
  // 只打印结构与关键字段，避免刷屏
  try {
    const j = JSON.parse(text);
    const msg = j?.choices?.[0]?.message;
    console.log(JSON.stringify({
      id: j?.id,
      model: j?.model,
      finish_reason: j?.choices?.[0]?.finish_reason,
      has_tool_calls: Array.isArray(msg?.tool_calls),
      tool_calls: msg?.tool_calls,
      content_head: typeof msg?.content === 'string' ? msg.content.slice(0, 200) : null,
      usage: j?.usage,
      error: j?.error,
    }, null, 1).slice(0, 900));
  } catch {
    console.log(text.slice(0, 500));
  }
} catch (e) {
  console.log('chat probe failed:', e?.message);
}
