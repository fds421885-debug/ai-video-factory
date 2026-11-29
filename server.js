const express = require('express');
const path = require('path');

const app = express();
app.use(express.json({ limit: '30kb' }));
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.static(path.join(__dirname, 'public'), { etag: true, maxAge: 0 }));

const PORT = process.env.PORT || 3000;
const OWNER = process.env.GITHUB_OWNER;
const REPO = process.env.GITHUB_REPO;
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
const MODEL_FALLBACKS = [GEMINI_MODEL, 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview'].filter((m, i, a) => a.indexOf(m) === i);
let activeModel = GEMINI_MODEL;
const GEMINI_TIMEOUT_MS = 55_000;
const GITHUB_TIMEOUT_MS = 20_000;
const MAX_GEMINI_ATTEMPTS = 5;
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

function safeUserError(error) {
  const status = error?.status;
  const msg = String(error?.message || '');
  if (status === 401 || status === 403) return 'رفض Gemini الطلب. تحقق من صلاحية GEMINI_API_KEY وإتاحة Gemini API للمشروع.';
  if (status === 400) return 'Gemini رفض صيغة الطلب أو إعدادات النموذج. راجع اسم النموذج وإعداداته في Render.';
  if (status === 429 || status === 503 || status === 504 || /high demand|overload|temporarily unavailable|resource_exhausted|unavailable/i.test(msg)) {
    return 'خدمة Gemini مزدحمة حاليًا، ولم تنجح المحاولات المحدودة. انتظر قليلًا ثم أعد المحاولة.';
  }
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timeout|timed out/i.test(msg)) {
    return 'استغرق Gemini وقتًا أطول من المهلة المحددة. أوقفنا الانتظار بدل ترك المهمة معلقة؛ أعد المحاولة بعد قليل.';
  }
  if (error?.name === 'TypeError' || /fetch failed|network|ENOTFOUND|ECONN/i.test(msg)) {
    return 'تعذر الاتصال بخدمة Gemini مؤقتًا. تحقق من اتصال الخادم ثم أعد المحاولة.';
  }
  return msg || 'حدث خطأ غير معروف أثناء إنشاء المشهد.';
}

async function fetchWithTimeout(url, options, timeoutMs) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

async function readJson(response) {
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { message: raw || 'استجابة غير مفهومة' }; }
  if (!response.ok) {
    const error = new Error(data.error?.message || data.message || `HTTP ${response.status}`);
    error.status = response.status;
    error.details = data;
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) error.retryAfter = retryAfter;
    throw error;
  }
  return data;
}

function isRetryable(error) {
  if ([408, 425, 429, 500, 502, 503, 504].includes(error?.status)) return true;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return true;
  if (error?.name === 'TypeError') return true; // fetch network errors
  return /high demand|overload|temporarily unavailable|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(String(error?.message || ''));
}

function retryDelayMs(error, attempt) {
  const retryAfter = Number(error?.retryAfter);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 15_000);
  // Bounded exponential backoff with small jitter: approximately 2s, then 5s.
  const base = attempt === 1 ? 2_000 : 5_000;
  return base + Math.floor(Math.random() * 700);
}

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function collectText(node, parts, depth = 0) {
  if (!node || depth > 6) return;
  if (typeof node === 'string') return;
  if (Array.isArray(node)) { node.forEach(n => collectText(n, parts, depth + 1)); return; }
  if (node.type === 'thought' || node.type === 'thinking') return; // skip reasoning
  if (typeof node.text === 'string' && node.text.trim()) parts.push(node.text);
  if (node.content) collectText(node.content, parts, depth + 1);
}

function extractInteractionText(data) {
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text.trim();
  const parts = [];
  // New schema: steps[]; older schema: outputs[]; also tolerate candidates (generateContent shape).
  collectText(data.steps, parts);
  if (!parts.length) collectText(data.outputs, parts);
  if (!parts.length) for (const c of (data.candidates || [])) collectText(c.content?.parts, parts);
  return parts.join('\n').trim();
}

function enforceHyperFramesRoot(inputHtml) {
  let html = inputHtml.trim();
  html = html.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const required = 'id="root" data-composition-id="main" data-no-timeline data-start="0" data-duration="20" data-width="1080" data-height="1920"';
  const rootPattern = /<([a-z][\w:-]*)\b([^>]*data-composition-id=["'][^"']+["'][^>]*)>/i;
  if (rootPattern.test(html)) {
    html = html.replace(rootPattern, (full, tag, attrs) => {
      let next = attrs;
      if (!/\bid=/.test(next)) next += ' id="root"';
      next = next.replace(/data-composition-id=(["'])[^"']+\1/i, 'data-composition-id="main"');
      if (!/\bdata-no-timeline\b/i.test(next)) next += ' data-no-timeline';
      if (!/\bdata-start=/.test(next)) next += ' data-start="0"';
      if (!/\bdata-duration=/.test(next)) next += ' data-duration="20"';
      if (!/\bdata-width=/.test(next)) next += ' data-width="1080"';
      if (!/\bdata-height=/.test(next)) next += ' data-height="1920"';
      return `<${tag}${next}>`;
    });
  } else {
    const wrapper = `<div ${required}>`;
    if (/<body\b[^>]*>/i.test(html)) {
      html = html.replace(/(<body\b[^>]*>)/i, `$1\n${wrapper}`);
      html = html.replace(/<\/body>/i, '</div>\n</body>');
    } else {
      html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>${wrapper}${html}</div></body></html>`;
    }
  }
  if (!/<html\b|<!doctype html/i.test(html)) {
    html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"></head><body>${html}</body></html>`;
  }
  return html;
}

async function generateHtml(prompt, jobId) {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  let lastError;
  for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt++) {
    setJob(jobId, {
      stage: attempt === 1 ? 'gemini' : 'gemini_retry',
      attempt,
      maxAttempts: MAX_GEMINI_ATTEMPTS,
      message: attempt === 1
        ? 'يرسل الخادم طلب إنشاء المشهد إلى Gemini…'
        : `Gemini لم يستجب في المحاولة السابقة. إعادة المحاولة ${attempt}/${MAX_GEMINI_ATTEMPTS}…`,
      terminal: false
    });
    const started = Date.now();
    try {
      const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': process.env.GEMINI_API_KEY,
          'Api-Revision': process.env.GEMINI_API_REVISION || '2026-05-20'
        },
        body: JSON.stringify({
          model: activeModel,
          input: [
            'أنشئ مشهد فيديو عموديًا مدته 20 ثانية، بدقة 1080×1920 ومعدل 30 إطارًا في الثانية.',
            'أعد مستند HTML كاملًا فقط، ولا تكتب Markdown أو شرحًا خارج الكود.',
            'يجب أن يحتوي عنصر الجذر على: id="root" و data-composition-id="main" و data-no-timeline و data-start="0" و data-duration="20" و data-width="1080" و data-height="1920".',
            'استخدم HTML وCSS فقط دون GSAP أو مكتبات خارجية. اجعل الحركة عبر CSS @keyframes فقط، ولكل حركة عدد تكرارات محدود (1 أو عدد محدد) مع animation-fill-mode: both؛ لا تستخدم infinite ولا Date.now ولا Math.random.',
            'اجعل كل العناصر داخل عنصر الجذر، وثبّت أبعاد الصفحة وأخفِ overflow. استخدم ألوانًا متناسقة ونصوصًا عربية واضحة وخطًا احتياطيًا مناسبًا. لا تعتمد على ملفات محلية غير موجودة.',
            'تأكد أن جميع الحركات قابلة للتحديد عند أي إطار بواسطة HyperFrames، ولا تستخدم مؤقتات JavaScript أو requestAnimationFrame.',
            'فكرة الفيديو: ' + prompt
          ].join('\n'),
          generation_config: { thinking_level: 'low' }
        })
      }, GEMINI_TIMEOUT_MS);
      const data = await readJson(response);
      if (data.status && data.status !== 'completed') {
        const error = new Error(`Gemini interaction status: ${data.status}`);
        error.status = data.status === 'failed' ? 503 : undefined;
        throw error;
      }
      const text = extractInteractionText(data);
      if (!text) throw new Error('Gemini returned an empty response.');
      const html = enforceHyperFramesRoot(text);
      if (!/<html\b|<!doctype html/i.test(html) || !/data-composition-id=["']main["']/i.test(html)) {
        throw new Error('Gemini did not return a valid HyperFrames HTML composition.');
      }
      console.log(`[Gemini] job=${jobId} attempt=${attempt} duration_ms=${Date.now() - started} result=success`);
      return html;
    } catch (error) {
      lastError = error;
      const modelMissing = (error.status === 404 || (error.status === 400 && /model/i.test(String(error.message)))) && /model|not found|not supported/i.test(String(error.message));
      if (modelMissing) {
        const next = MODEL_FALLBACKS[MODEL_FALLBACKS.indexOf(activeModel) + 1];
        if (next) { console.warn(`[Gemini] model ${activeModel} rejected, switching to ${next}`); activeModel = next; attempt--; continue; }
      }
      console.error(`[Gemini] job=${jobId} attempt=${attempt} duration_ms=${Date.now() - started} status=${error.status || 'network'} name=${error.name || 'Error'} message=${String(error.message || '').slice(0, 240)}`);
      const overloaded = [429, 503, 504].includes(error.status) || /high demand|overload/i.test(String(error.message));
      if (overloaded) {
        const next = MODEL_FALLBACKS[(MODEL_FALLBACKS.indexOf(activeModel) + 1) % MODEL_FALLBACKS.length];
        if (next !== activeModel) { console.warn(`[Gemini] ${activeModel} overloaded, trying ${next}`); activeModel = next; }
      }
      if (!isRetryable(error) || attempt === MAX_GEMINI_ATTEMPTS) break;
      const delay = retryDelayMs(error, attempt);
      setJob(jobId, {
        stage: 'gemini_retry', attempt, maxAttempts: MAX_GEMINI_ATTEMPTS,
        message: `Gemini مشغول أو لم يستجب. سنعيد المحاولة ${attempt + 1}/${MAX_GEMINI_ATTEMPTS} بعد ${Math.ceil(delay / 1000)} ثوانٍ…`,
        retryInMs: delay, terminal: false
      });
      await wait(delay);
    }
  }
  const finalError = new Error(safeUserError(lastError));
  finalError.cause = lastError;
  throw finalError;
}

function githubHeaders() {
  return {
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  };
}

async function githubJson(url, options = {}) {
  const response = await fetchWithTimeout(url, { ...options, headers: { ...githubHeaders(), ...(options.headers || {}) } }, GITHUB_TIMEOUT_MS);
  return readJson(response);
}

async function uploadScene(html, jobId) {
  const apiBase = `https://api.github.com/repos/${OWNER}/${REPO}`;
  const filePath = `scenes/${jobId}.html`;
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  const getResponse = await fetchWithTimeout(`${apiBase}/contents/${encodedPath}?ref=${encodeURIComponent(BRANCH)}`, {
    headers: githubHeaders()
  }, GITHUB_TIMEOUT_MS);
  let sha;
  if (getResponse.ok) sha = (await getResponse.json()).sha;
  else if (getResponse.status !== 404) await readJson(getResponse);

  const payload = {
    message: `Generate video scene ${jobId}`,
    content: Buffer.from(html, 'utf8').toString('base64'),
    branch: BRANCH
  };
  if (sha) payload.sha = sha;
  await githubJson(`${apiBase}/contents/${encodedPath}`, {
    method: 'PUT', body: JSON.stringify(payload)
  });
  return filePath;
}

async function dispatchWorkflow(jobId) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/render.yml/dispatches`;
  const response = await fetchWithTimeout(url, {
    method: 'POST', headers: githubHeaders(),
    body: JSON.stringify({ ref: BRANCH, inputs: { job_id: jobId, width: '1080', height: '1920', fps: '30' } })
  }, GITHUB_TIMEOUT_MS);
  if (response.status !== 204 && response.status !== 200) await readJson(response);
}

async function runGeneration(jobId, prompt) {
  try {
    const html = await generateHtml(prompt, jobId);
    setJob(jobId, { stage: 'upload', message: 'اكتمل المشهد. جارٍ رفع ملف HTML الخاص بهذه المهمة إلى GitHub…' });
    await uploadScene(html, jobId);
    setJob(jobId, { stage: 'dispatch', message: 'تم رفع المشهد. جارٍ تشغيل محرك HyperFrames…' });
    await dispatchWorkflow(jobId);
    const dispatchedAt = new Date().toISOString();
    setJob(jobId, {
      stage: 'queued', message: 'قبل GitHub مهمة الرندر. ننتظر ظهور تشغيلها وبدء الخطوات…',
      dispatchedAt, terminal: false,
      actionsUrl: `https://github.com/${OWNER}/${REPO}/actions`
    });
  } catch (error) {
    const message = error.message || 'حدث خطأ غير معروف.';
    console.error(`[Generation] job=${jobId} failed: ${message}`);
    setJob(jobId, { stage: 'failed', message, error: message, terminal: true });
  }
}

async function getWorkflowProgress(job) {
  const apiBase = `https://api.github.com/repos/${OWNER}/${REPO}`;
  const runsUrl = `${apiBase}/actions/workflows/render.yml/runs?branch=${encodeURIComponent(BRANCH)}&event=workflow_dispatch&per_page=30`;
  const runsData = await githubJson(runsUrl);
  const expectedTitle = `Video ${job.jobId}`;
  const run = (runsData.workflow_runs || []).find(r => r.display_title === expectedTitle || (r.display_title || '').includes(job.jobId));
  if (!run) {
    const seconds = job.dispatchedAt ? Math.floor((Date.now() - Date.parse(job.dispatchedAt)) / 1000) : 0;
    return {
      ...job, stage: 'queued',
      message: seconds > 120
        ? `أرسلنا المهمة إلى GitHub منذ ${Math.floor(seconds / 60)} دقيقة، لكن تشغيلها لم يظهر في سجل Actions بعد. افتح سجل GitHub للتحقق من صلاحيات Actions أو إعداد workflow.`
        : 'تم إرسال المهمة إلى GitHub. ننتظر ظهور تشغيلها في Actions…',
      actionsUrl: job.actionsUrl || `https://github.com/${OWNER}/${REPO}/actions`
    };
  }

  const jobsData = await githubJson(run.jobs_url);
  const allSteps = (jobsData.jobs || []).flatMap(j => (j.steps || []).map(s => ({ ...s, jobName: j.name })));
  const active = allSteps.find(s => s.status === 'in_progress');
  const failed = allSteps.find(s => s.conclusion === 'failure');
  const completed = run.status === 'completed';
  let stage = 'render';
  let message = 'يجري تنفيذ خطوات إنتاج الفيديو…';

  if (completed && run.conclusion === 'success') {
    stage = 'completed'; message = 'اكتمل الفيديو بنجاح! افتح تشغيل GitHub Actions ثم قسم Artifacts لتنزيل MP4.';
  } else if (completed) {
    stage = 'failed'; message = failed ? `تعطلت خطوة: ${failed.name}` : `انتهت المهمة بحالة: ${run.conclusion || 'غير معروفة'}`;
  } else if (['queued', 'waiting', 'requested', 'pending'].includes(run.status)) {
    stage = 'queued'; message = 'مهمة الفيديو في قائمة انتظار GitHub Actions…';
  } else if (run.status === 'in_progress' && active) {
    const name = active.name.toLowerCase();
    if (name.includes('checkout')) { stage = 'checkout'; message = 'يجري سحب ملفات المشهد وتجهيز المشروع…'; }
    else if (name.includes('node') || name.includes('initialize')) { stage = 'setup'; message = 'يجري تجهيز بيئة Node.js ومشروع HyperFrames…'; }
    else if (name.includes('install')) { stage = 'install'; message = 'يجري تثبيت أدوات الرندر والخطوط…'; }
    else if (name.includes('check') || name.includes('lint')) { stage = 'check'; message = 'يجري فحص تركيب المشهد ومحرك الرندر…'; }
    else if (name.includes('render')) { stage = 'render'; message = 'يجري الآن رندر الفيديو إطارًا بإطار…'; }
    else if (name.includes('upload')) { stage = 'upload_result'; message = 'اكتمل الرندر. جارٍ رفع ملف MP4 إلى Artifacts…'; }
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
    if (prompt.length < 8) return res.status(400).json({ success: false, error: 'اكتب وصفًا للفيديو لا يقل عن 8 أحرف.' });
    if (prompt.length > 2000) return res.status(400).json({ success: false, error: 'الوصف طويل جدًا؛ الحد الأقصى 2000 حرف.' });
    const jobId = `${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
    setJob(jobId, { stage: 'starting', message: 'استلمنا طلبك ونجهز المهمة…', terminal: false });
    res.status(202).json({ success: true, jobId });
    runGeneration(jobId, prompt);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message || 'حدث خطأ في إعدادات الخادم.' });
  }
});

app.get('/api/status/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'لم نعثر على هذه المهمة. ربما أعيد تشغيل الخادم؛ ابدأ طلبًا جديدًا.' });
  try {
    if (['queued', 'checkout', 'setup', 'install', 'check', 'render', 'upload_result'].includes(job.stage)) {
      const latest = await getWorkflowProgress(job);
      setJob(job.jobId, latest);
      return res.json({ success: true, ...latest });
    }
    return res.json({ success: true, ...job });
  } catch (error) {
    console.warn(`[Status] job=${job.jobId} GitHub polling failed: ${error.message}`);
    return res.json({ success: true, ...job, pollingWarning: 'تعذر تحديث الحالة من GitHub للحظة؛ سنحاول مجددًا تلقائيًا.' });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true, model: activeModel }));

// Checks the real keys: open /api/diagnose to see exactly what is broken.
app.get('/api/diagnose', async (_req, res) => {
  const out = { env: {}, gemini: null, github: null, workflow: null };
  out.env = { GEMINI_API_KEY: !!process.env.GEMINI_API_KEY, GITHUB_TOKEN: !!process.env.GITHUB_TOKEN, GITHUB_OWNER: OWNER || null, GITHUB_REPO: REPO || null, GITHUB_BRANCH: BRANCH, model: activeModel };
  try {
    const r = await fetchWithTimeout('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY || '', 'Api-Revision': process.env.GEMINI_API_REVISION || '2026-05-20' },
      body: JSON.stringify({ model: activeModel, input: 'Reply with the single word: ok', generation_config: { thinking_level: 'low' } })
    }, GEMINI_TIMEOUT_MS);
    const data = await readJson(r);
    out.gemini = { ok: true, text: extractInteractionText(data).slice(0, 40) || '(رد فارغ)', keys: Object.keys(data) };
  } catch (e) { out.gemini = { ok: false, status: e.status || null, error: String(e.message).slice(0, 300) }; }
  try {
    const repo = await githubJson(`https://api.github.com/repos/${OWNER}/${REPO}`);
    out.github = { ok: true, repo: repo.full_name, canPush: repo.permissions?.push ?? 'unknown' };
    const wf = await githubJson(`https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/render.yml`);
    out.workflow = { ok: true, state: wf.state };
  } catch (e) {
    const target = out.github ? 'workflow' : 'github';
    out[target] = { ok: false, status: e.status || null, error: String(e.message).slice(0, 300) };
  }
  res.json(out);
});
app.listen(PORT, () => console.log(`AI Video Factory listening on port ${PORT}`));
