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
const jobs = new Map();

function requiredEnv() {
  const missing = [];
  if (!process.env.GEMINI_API_KEY) missing.push('GEMINI_API_KEY');
  if (!process.env.GITHUB_TOKEN) missing.push('GITHUB_TOKEN');
  if (!OWNER) missing.push('GITHUB_OWNER');
  if (!REPO) missing.push('GITHUB_REPO');
  if (missing.length) throw new Error('إعدادات الخادم الناقصة: ' + missing.join(', '));
}

function setJob(jobId, patch) {
  const current = jobs.get(jobId) || { jobId, createdAt: Date.now() };
  jobs.set(jobId, { ...current, ...patch, updatedAt: Date.now() });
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

function githubHeaders() {
  return {
    'Authorization': `Bearer ${process.env.GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  };
}

async function generateHtml(prompt) {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      model: GEMINI_MODEL,
      input: [
        'أنشئ مشهداً بصرياً قصيراً قابلاً للرندر كفيديو عمودي 1080x1920.',
        'أعد ملف HTML كاملاً فقط، مع CSS داخل الملف، دون Markdown أو شرح.',
        'استخدم HTML وCSS قياسيين، واجعل المشهد ذاتي الاكتفاء ولا تعتمد على ملفات محلية غير موجودة.',
        'أضف حركة CSS واضحة ومتزامنة ومناسبة للفيديو، واستخدم خط Cairo عند توفر الإنترنت مع بدائل عربية.',
        'الفكرة: ' + prompt
      ].join('\n')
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
  let html = parts.join('\n').trim();
  html = html.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!html || !/<html|<!doctype html/i.test(html)) {
    throw new Error('Gemini لم يُرجع صفحة HTML صالحة. جرّب وصفاً أوضح.');
  }
  return html;
}

async function uploadScene(html, jobId) {
  const apiBase = `https://api.github.com/repos/${OWNER}/${REPO}`;
  const filePath = 'scene.html';
  const headers = githubHeaders();
  const getResponse = await fetch(`${apiBase}/contents/${filePath}?ref=${encodeURIComponent(BRANCH)}`, { headers });
  let sha;
  if (getResponse.ok) sha = (await getResponse.json()).sha;
  else if (getResponse.status !== 404) await readJson(getResponse);

  const payload = {
    message: `Generate video scene ${jobId}`,
    content: Buffer.from(html, 'utf8').toString('base64'),
    branch: BRANCH
  };
  if (sha) payload.sha = sha;
  await readJson(await fetch(`${apiBase}/contents/${filePath}`, {
    method: 'PUT', headers, body: JSON.stringify(payload)
  }));
}

async function dispatchWorkflow(jobId) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/render.yml/dispatches`;
  const response = await fetch(url, {
    method: 'POST', headers: githubHeaders(),
    body: JSON.stringify({
      ref: BRANCH,
      inputs: { job_id: jobId, width: '1080', height: '1920', fps: '30' }
    })
  });
  if (response.status !== 200 && response.status !== 204) await readJson(response);
}

async function runGeneration(jobId, prompt) {
  try {
    setJob(jobId, { stage: 'gemini', message: 'يكتب Gemini المشهد ويحوله إلى HTML…', terminal: false });
    const html = await generateHtml(prompt);
    setJob(jobId, { stage: 'upload', message: 'اكتمل المشهد. جارٍ رفعه إلى GitHub…' });
    await uploadScene(html, jobId);
    setJob(jobId, { stage: 'dispatch', message: 'تم رفع المشهد. جارٍ تشغيل محرك الرندر…' });
    await dispatchWorkflow(jobId);
    setJob(jobId, {
      stage: 'queued', message: 'أُرسلت مهمة الفيديو إلى GitHub Actions، ننتظر بدء التنفيذ…',
      dispatchedAt: new Date().toISOString(), terminal: false,
      actionsUrl: `https://github.com/${OWNER}/${REPO}/actions`
    });
  } catch (error) {
    console.error(`Generation ${jobId} failed:`, error.message);
    setJob(jobId, { stage: 'failed', message: error.message || 'حدث خطأ غير معروف.', error: error.message, terminal: true });
  }
}

async function getWorkflowProgress(job) {
  const headers = githubHeaders();
  const runsUrl = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/render.yml/runs?branch=${encodeURIComponent(BRANCH)}&event=workflow_dispatch&per_page=20`;
  const runsData = await readJson(await fetch(runsUrl, { headers }));
  const expectedTitle = `Video ${job.jobId}`;
  const run = (runsData.workflow_runs || []).find(r =>
    r.display_title === expectedTitle || r.name === expectedTitle ||
    (r.display_title || '').includes(job.jobId)
  );
  if (!run) return {
    ...job, stage: 'queued', message: 'المهمة في قائمة الانتظار. GitHub يستعد لتشغيلها…',
    actionsUrl: job.actionsUrl || `https://github.com/${OWNER}/${REPO}/actions`
  };

  const jobsData = await readJson(await fetch(run.jobs_url, { headers }));
  const allSteps = (jobsData.jobs || []).flatMap(j => (j.steps || []).map(s => ({ ...s, jobName: j.name })));
  const active = allSteps.find(s => s.status === 'in_progress');
  const failed = allSteps.find(s => s.conclusion === 'failure');
  const completed = run.status === 'completed';
  let stage = 'render';
  let message = 'يجري تنفيذ خطوات إنتاج الفيديو…';

  if (completed && run.conclusion === 'success') {
    stage = 'completed'; message = 'اكتمل الفيديو بنجاح! افتح سجل المهمة لتنزيل الملف.';
  } else if (completed) {
    stage = 'failed'; message = failed ? `تعطلت خطوة: ${failed.name}` : `انتهت المهمة بحالة: ${run.conclusion || 'غير معروفة'}`;
  } else if (run.status === 'queued' || run.status === 'waiting' || run.status === 'requested') {
    stage = 'queued'; message = 'المهمة في قائمة الانتظار لدى GitHub…';
  } else if (run.status === 'in_progress' && active) {
    const name = active.name.toLowerCase();
    if (name.includes('checkout')) { stage = 'checkout'; message = 'يجري تجهيز ملفات المشروع…'; }
    else if (name.includes('node')) { stage = 'setup'; message = 'يجري تجهيز بيئة Node.js…'; }
    else if (name.includes('install')) { stage = 'install'; message = 'يجري تثبيت أدوات الرندر…'; }
    else if (name.includes('check')) { stage = 'check'; message = 'يجري فحص محرك الفيديو…'; }
    else if (name.includes('render')) { stage = 'render'; message = 'يجري الآن رندر الفيديو. قد تستغرق هذه الخطوة وقتاً، لكن المهمة ما زالت تعمل…'; }
    else if (name.includes('upload')) { stage = 'upload_result'; message = 'اكتمل الرندر. جارٍ تجهيز ملف الفيديو للتحميل…'; }
    else { stage = 'render'; message = `الخطوة الحالية: ${active.name}`; }
  }

  const doneSteps = allSteps.filter(s => s.status === 'completed').length;
  return {
    ...job, stage, message, runStatus: run.status, conclusion: run.conclusion,
    runId: run.id, actionsUrl: run.html_url,
    steps: allSteps.map(s => ({ name: s.name, status: s.status, conclusion: s.conclusion })),
    completedSteps: doneSteps, totalSteps: allSteps.length,
    terminal: completed
  };
}

app.post('/api/generate', (req, res) => {
  try {
    requiredEnv();
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (prompt.length < 8) return res.status(400).json({ success: false, error: 'اكتب وصفاً للفيديو لا يقل عن 8 أحرف.' });
    if (prompt.length > 2000) return res.status(400).json({ success: false, error: 'الوصف طويل جداً؛ الحد الأقصى 2000 حرف.' });
    const jobId = `${Date.now()}`;
    setJob(jobId, { stage: 'starting', message: 'بدأنا تجهيز طلبك…', terminal: false });
    res.status(202).json({ success: true, jobId });
    runGeneration(jobId, prompt);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message || 'حدث خطأ في إعدادات الخادم.' });
  }
});

app.get('/api/status/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'لم نعثر على هذه المهمة. ربما أعيد تشغيل الخادم؛ ابدأ طلباً جديداً.' });
  try {
    if (['queued', 'checkout', 'setup', 'install', 'check', 'render', 'upload_result'].includes(job.stage)) {
      const latest = await getWorkflowProgress(job);
      setJob(job.jobId, latest);
      return res.json({ success: true, ...latest });
    }
    return res.json({ success: true, ...job });
  } catch (error) {
    // A temporary GitHub API/network error must not turn a running render into a failed job.
    return res.json({ success: true, ...job, pollingWarning: 'تعذر تحديث الحالة للحظة؛ سنحاول مجدداً تلقائياً.' });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));
app.listen(PORT, () => console.log(`AI Video Factory listening on port ${PORT}`));
