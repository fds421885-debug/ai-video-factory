const express = require('express');
const path = require('path');

const app = express();
app.use(express.json({ limit: '30kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const OWNER = process.env.GITHUB_OWNER;
const REPO = process.env.GITHUB_REPO;
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

function requiredEnv() {
  const missing = [];
  if (!process.env.GEMINI_API_KEY) missing.push('GEMINI_API_KEY');
  if (!process.env.GITHUB_TOKEN) missing.push('GITHUB_TOKEN');
  if (!OWNER) missing.push('GITHUB_OWNER');
  if (!REPO) missing.push('GITHUB_REPO');
  if (missing.length) {
    throw new Error('إعدادات الخادم الناقصة: ' + missing.join(', '));
  }
}

async function readJson(response) {
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; }
  catch { data = { message: text || 'استجابة غير مفهومة' }; }
  if (!response.ok) {
    const message = data.error?.message || data.message || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
}

async function generateHtml(prompt) {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': process.env.GEMINI_API_KEY
    },
    body: JSON.stringify({
      model: GEMINI_MODEL,
      input: [
        'أنشئ مشهداً بصرياً قصيراً قابلاً للرندر كفيديو عمودي 1080x1920.',
        'أعد ملف HTML كاملاً فقط، مع CSS داخل الملف، دون Markdown أو شرح.',
        'استخدم HTML وCSS قياسيين، واجعل المشهد ذاتي الاكتفاء ولا تعتمد على صور أو ملفات محلية غير موجودة.',
        'أضف حركة CSS واضحة ومتزامنة ومناسبة للفيديو، واستخدم خط Cairo عند توفر الإنترنت مع بدائل عربية.',
        'الفكرة: ' + prompt
      ].join('\\n')
    })
  });
  const data = await readJson(response);

  const parts = [];
  for (const step of (data.steps || [])) {
    if (step.type === 'model_output') {
      for (const item of (step.content || [])) {
        if (item.type === 'text' && item.text) parts.push(item.text);
      }
    }
  }
  let html = parts.join('\\n').trim();
  html = html.replace(/^```(?:html)?\\s*/i, '').replace(/\\s*```$/, '').trim();
  if (!html || !/<html|<!doctype html/i.test(html)) {
    throw new Error('Gemini لم يُرجع صفحة HTML صالحة. جرّب وصفاً أوضح.');
  }
  return html;
}

async function uploadScene(html, jobId) {
  const apiBase = `https://api.github.com/repos/${OWNER}/${REPO}`;
  const filePath = 'scene.html';
  const headers = {
    'Authorization': `Bearer ${process.env.GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10',
    'Content-Type': 'application/json'
  };

  const getResponse = await fetch(`${apiBase}/contents/${filePath}?ref=${encodeURIComponent(BRANCH)}`, { headers });
  let sha;
  if (getResponse.ok) {
    const existing = await getResponse.json();
    sha = existing.sha;
  } else if (getResponse.status !== 404) {
    await readJson(getResponse);
  }

  const payload = {
    message: `Generate video scene ${jobId}`,
    content: Buffer.from(html, 'utf8').toString('base64'),
    branch: BRANCH
  };
  if (sha) payload.sha = sha;

  const putResponse = await fetch(`${apiBase}/contents/${filePath}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(payload)
  });
  await readJson(putResponse);
}

async function dispatchWorkflow(jobId) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/render.yml/dispatches`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      ref: BRANCH,
      inputs: { job_id: jobId, width: '1080', height: '1920', fps: '30' }
    })
  });

  if (response.status !== 200 && response.status !== 204) {
    await readJson(response);
  }
  let result = {};
  if (response.status === 200) result = await response.json();
  return result;
}

app.post('/api/generate', async (req, res) => {
  try {
    requiredEnv();
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (prompt.length < 8) {
      return res.status(400).json({ success: false, error: 'اكتب وصفاً للفيديو لا يقل عن 8 أحرف.' });
    }
    if (prompt.length > 2000) {
      return res.status(400).json({ success: false, error: 'الوصف طويل جداً؛ الحد الأقصى 2000 حرف.' });
    }

    const jobId = `${Date.now()}`;
    const html = await generateHtml(prompt);
    await uploadScene(html, jobId);
    const run = await dispatchWorkflow(jobId);

    res.json({
      success: true,
      jobId,
      actionsUrl: run.html_url || `https://github.com/${OWNER}/${REPO}/actions`
    });
  } catch (error) {
    console.error('Generate error:', error.message);
    res.status(500).json({ success: false, error: error.message || 'حدث خطأ غير معروف.' });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`AI Video Factory listening on port ${PORT}`));
