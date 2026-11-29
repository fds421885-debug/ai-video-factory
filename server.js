const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');

const app = express();
app.use(express.json({ limit: '700kb' }));
app.use('/api', (_q, r, n) => { r.set('Cache-Control', 'no-store'); n(); });
app.use(express.static(path.join(__dirname, 'public'), { etag: true, maxAge: 0 }));

const PORT = process.env.PORT || 3000;
const OWNER = process.env.GITHUB_OWNER, REPO = process.env.GITHUB_REPO;
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
const MODEL_FALLBACKS = [GEMINI_MODEL, 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview'].filter((m, i, a) => a.indexOf(m) === i);
let activeModel = GEMINI_MODEL;
const GEMINI_API_MODE = (process.env.GEMINI_API || 'generate').toLowerCase();
const GEMINI_TIMEOUT_MS = 90_000, GITHUB_TIMEOUT_MS = 20_000, UPLOAD_TIMEOUT_MS = 120_000;
const MAX_GEMINI_ATTEMPTS = 5, MAX_UPLOAD = 40 * 1024 * 1024;
const FORMATS = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };
const UPLOAD_DIR = path.join(os.tmpdir(), 'avf-uploads');
const jobs = new Map(), sessions = new Map();

/* ---------- helpers ---------- */
const wait = ms => new Promise(r => setTimeout(r, ms));
const fetchWithTimeout = (url, o, ms) => fetch(url, { ...o, signal: AbortSignal.timeout(ms) });
function setJob(id, patch) { jobs.set(id, { ...(jobs.get(id) || { jobId: id, createdAt: Date.now() }), ...patch, updatedAt: Date.now() }); }
const newId = () => `${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
function cleanSid(s) { s = String(s || ''); if (!/^[A-Za-z0-9-]{8,64}$/.test(s)) throw Object.assign(new Error('معرّف الجلسة غير صالح.'), { code: 400 }); return s; }
function needEnv(...keys) {
  const miss = keys.filter(k => !process.env[k] && !(k === 'GITHUB_OWNER' && OWNER) && !(k === 'GITHUB_REPO' && REPO));
  if (miss.length) throw Object.assign(new Error('إعدادات الخادم الناقصة: ' + miss.join(', ')), { code: 500 });
}
function getSession(sid) {
  if (sessions.has(sid)) return sessions.get(sid);
  const dir = path.join(UPLOAD_DIR, sid); let assets = [];
  try { assets = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch {}
  const s = { sid, dir, assets }; sessions.set(sid, s); return s;
}
const saveMeta = s => fs.writeFileSync(path.join(s.dir, 'meta.json'), JSON.stringify(s.assets));
const fail = (res, e) => res.status(e.code || 500).json({ success: false, error: e.message || 'خطأ غير معروف.' });

async function readJson(response) {
  const raw = await response.text(); let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw || 'استجابة غير مفهومة' }; }
  if (!response.ok) {
    const e = new Error(data.error?.message || data.message || `HTTP ${response.status}`);
    e.status = response.status; e.details = data;
    const ra = response.headers.get('retry-after'); if (ra) e.retryAfter = ra;
    throw e;
  }
  return data;
}

/* ---------- Gemini ---------- */
function safeUserError(e) {
  const st = e?.status, msg = String(e?.message || '');
  if (st === 401 || st === 403) return 'رفض Gemini الطلب. تحقق من صلاحية GEMINI_API_KEY.';
  if (st === 400) return 'Gemini رفض الطلب: ' + msg.slice(0, 160);
  if ([429, 503, 504].includes(st) || /high demand|overload|unavailable|resource_exhausted/i.test(msg)) return 'خدمة Gemini مزدحمة حاليًا. انتظر قليلًا ثم أعد المحاولة.';
  if (['TimeoutError', 'AbortError'].includes(e?.name) || /timeout|timed out/i.test(msg)) return 'استغرق Gemini وقتًا أطول من المهلة. أعد المحاولة بعد قليل.';
  if (e?.name === 'TypeError' || /fetch failed|network|ENOTFOUND|ECONN/i.test(msg)) return 'تعذر الاتصال بـ Gemini مؤقتًا.';
  return msg || 'حدث خطأ غير معروف أثناء إنشاء المشهد.';
}
function isRetryable(e) {
  return [408, 425, 429, 500, 502, 503, 504].includes(e?.status) || ['TimeoutError', 'AbortError', 'TypeError'].includes(e?.name) ||
    /high demand|overload|temporarily unavailable|fetch failed|ECONNRESET|ETIMEDOUT/i.test(String(e?.message || ''));
}
const retryDelayMs = (e, a) => { const ra = Number(e?.retryAfter); return (Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 15000) : (a === 1 ? 2000 : 5000)) + Math.floor(Math.random() * 700); };

async function callGemini(model, text, timeoutMs, mode = GEMINI_API_MODE, images = []) {
  const key = process.env.GEMINI_API_KEY || '';
  if (mode === 'interactions') {
    return readJson(await fetchWithTimeout('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key, 'Api-Revision': process.env.GEMINI_API_REVISION || '2026-05-20' },
      body: JSON.stringify({ model, input: text, generation_config: { thinking_level: 'low' } })
    }, timeoutMs));
  }
  return readJson(await fetchWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }, ...images.flatMap(im => [{ text: `معاينة ${im.label}:` }, { inlineData: { mimeType: 'image/jpeg', data: im.data } }])] }], generationConfig: { thinkingConfig: { thinkingLevel: 'low' }, maxOutputTokens: 24000 } })
  }, timeoutMs));
}
function collectText(n, parts, d = 0) {
  if (!n || d > 6 || typeof n === 'string') return;
  if (Array.isArray(n)) return n.forEach(x => collectText(x, parts, d + 1));
  if (n.type === 'thought' || n.type === 'thinking' || n.thought === true) return;
  if (typeof n.text === 'string' && n.text.trim()) parts.push(n.text);
  if (n.content) collectText(n.content, parts, d + 1);
}
function extractInteractionText(data) {
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text.trim();
  const parts = [];
  collectText(data.steps, parts);
  if (!parts.length) collectText(data.outputs, parts);
  if (!parts.length) for (const c of (data.candidates || [])) collectText(c.content?.parts, parts);
  return parts.join('\n').trim();
}

function setAttr(attrs, name, value, onlyIfMissing) {
  const re = new RegExp(`(?<![\\w-])${name}=(["'])[^"']*\\1`, 'i');
  if (re.test(attrs)) return onlyIfMissing ? attrs : attrs.replace(re, `${name}="${value}"`);
  return attrs + ` ${name}="${value}"`;
}
function enforceHyperFramesRoot(input, w, h) {
  let html = input.trim().replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const s = html.search(/<!doctype html|<html\b/i); if (s > 0) html = html.slice(s);
  const e = html.toLowerCase().lastIndexOf('</html>'); if (e > 0) html = html.slice(0, e + 7);
  const fix = (tag, attrs) => {
    let a = attrs;
    a = setAttr(a, 'id', 'root', true); a = setAttr(a, 'data-composition-id', 'main');
    if (!/\bdata-no-timeline\b/i.test(a)) a += ' data-no-timeline';
    a = setAttr(a, 'data-start', '0', true); a = setAttr(a, 'data-duration', '20', true);
    const m = a.match(/data-duration="([\d.]+)"/i); const dur = Math.min(120, Math.max(3, Number(m?.[1]) || 20));
    a = setAttr(a, 'data-duration', dur); a = setAttr(a, 'data-width', w); a = setAttr(a, 'data-height', h);
    return `<${tag}${a}>`;
  };
  const rootRe = /<([a-z][\w:-]*)\b([^>]*data-composition-id=["'][^"']+["'][^>]*)>/i;
  if (rootRe.test(html)) html = html.replace(rootRe, (_f, t, a) => fix(t, a));
  else {
    const wrap = fix('div', '');
    if (/<body\b[^>]*>/i.test(html)) html = html.replace(/(<body\b[^>]*>)/i, `$1\n${wrap}`).replace(/<\/body>/i, '</div>\n</body>');
    else html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"></head><body>${wrap}${html}</div></body></html>`;
  }
  if (!/<html\b|<!doctype html/i.test(html)) html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"></head><body>${html}</body></html>`;
  return html;
}

function sessionImages(session) {
  const out = [];
  for (const a of session.assets) (a.thumbs || []).forEach((d, i) => out.push({ label: `assets/${a.name}${a.kind === 'video' ? ` (لقطة ${i + 1} من الفيديو)` : ''}`, data: d }));
  return out.slice(0, 9);
}
const pub = a => ({ name: a.name, kind: a.kind, original: a.original, size: a.size, duration: a.duration, hasThumbs: !!a.thumbs?.length });

function buildPrompt(session, message, currentHtml, [w, h], external = false) {
  const big = Math.round(w * 0.1), mid = Math.round(w * 0.052);
  const L = [
    `أنت مخرج ومصمم حركة (Motion Designer) محترف يصنع فيديوهات سوشيال ميديا عالية الجودة. أنشئ فيديو بدقة ${w}×${h} و30 إطارًا/ثانية كمستند HTML واحد.`,
    `الجذر: عنصر يحمل id="root" و data-composition-id="main" و data-no-timeline و data-start="0" و data-duration="<مدة بالثواني بين 8 و 60>" و data-width="${w}" و data-height="${h}"، وكل المحتوى بداخله بأبعاد ثابتة وoverflow:hidden.`,
    'التقنية: HTML وCSS فقط. الحركة بـ CSS @keyframes مع animation-fill-mode: both وتكرار محدود (ممنوع infinite وJavaScript وDate.now وMath.random والمؤقتات). ممنوع مكتبات أو ملفات خارجية. استخدم animation-delay لضبط التوقيت بالثواني بدقة.',
    'قواعد الجودة (إلزامية):',
    `1) خطة زمنية: قسّم الفيديو إلى 3–6 مشاهد بتوقيت صريح (مثال: مشهد 1 من 0 إلى 4 ث). كل مشهد يدخل ويخرج بانتقال سلس (fade/slide/scale) ولا تترك أي لحظة جامدة أو فارغة.`,
    `2) الحجم: العنوان الرئيسي لا يقل عن ${big}px وسميك، والنص الثانوي لا يقل عن ${mid}px. يجب أن يشغل المحتوى 65–85% من الإطار مع هوامش آمنة ${Math.round(w * 0.07)}px. ممنوع العناصر الصغيرة المتناثرة وسط مساحة فارغة.`,
    '3) التباين والألوان: لوحة من 3 ألوان + لون تمييز لافت. نص فاتح ناصع على خلفية داكنة غنية (تدرجات) أو العكس، وتباين قوي. ممنوع الخلفية السوداء المعتمة المسطحة.',
    '4) الحركة المستمرة: خلفية حية طوال المدة (تدرج متحرك ببطء، أشكال هندسية أو جسيمات تطفو، توهج)، وكل عنصر يدخل بحركة (translate + scale + opacity، مع تتابع stagger). استخدم easing مثل cubic-bezier(.2,.8,.2,1).',
    '5) الخطوط: font-family: "Noto Kufi Arabic","Noto Sans Arabic",Tahoma,sans-serif وبعضها font-weight 800 للعناوين. النص العربي واضح، قصير، وبلا تشكيل زائد.',
    '6) المحتوى: عبارات قوية ومختصرة (3–7 كلمات للعنوان)، وفي النهاية مشهد ختامي بدعوة لاتخاذ إجراء. تجنّب الأيقونات الصغيرة والبطاقات الباهتة.'
  ];
  if (session.assets.length) {
    L.push('الملفات المرفوعة من المستخدم (استخدمها بالمسار النسبي بالضبط ولا تخترع غيرها، وبحجم كبير وبارز):');
    for (const a of session.assets) L.push(`- assets/${a.name} | ${{ image: 'صورة', video: 'فيديو', audio: 'صوت' }[a.kind]} | الاسم الأصلي: ${a.original}${a.duration ? ` | المدة: ${a.duration.toFixed(1)} ث` : ''}`);
    L.push('قواعد الوسائط: الصورة <img src="assets/..."> بحجم كبير مع تحريك بطيء (zoom/pan) بأسلوب Ken Burns. الفيديو <video class="clip" src="assets/..." muted playsinline data-start="<ث>" data-duration="<مدة>" data-track-index="1"></video> بملء الإطار أو بإطار مصمم. الصوت <audio src="assets/..." data-start="<ث>" data-duration="<مدة>" data-track-index="2" data-volume="1"></audio>. لإبقاء صوت الفيديو أضف audio منفصلًا بنفس المصدر. اجعل data-duration الكلي يتسع لأطول وسيط. استخدم كل ملف مرفوع ما لم يُطلب غير ذلك.' + (external ? '' : ' صور معاينة للملفات مرفقة بهذه الرسالة؛ انظر إلى محتواها وصمّم المشاهد حولها (ألوان تتناسق معها، وضع النص بعيدًا عن وجوه وعناصر مهمة).'));
  }
  if (currentHtml) L.push('المشهد الحالي (عدّله حسب الطلب مع الحفاظ على بقية التصميم، وأعد المستند كاملًا):', currentHtml.slice(0, 120000), 'طلب التعديل: ' + message);
  else L.push('فكرة الفيديو: ' + message);
  if (external) L.push('أعد الكود النهائي كاملًا داخل كتلة واحدة ```html بلا أي شرح قبلها أو بعدها.');
  else L.push('أعد مستند HTML كاملًا فقط، دون Markdown أو شرح.');
  return L.join('\n');
}

async function generateHtml(prompt, jobId, fmt, images = []) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt++) {
    setJob(jobId, { stage: attempt === 1 ? 'gemini' : 'gemini_retry', attempt, message: attempt === 1 ? 'جارٍ تصميم المشهد…' : `إعادة المحاولة ${attempt}/${MAX_GEMINI_ATTEMPTS}…`, terminal: false });
    const t0 = Date.now();
    try {
      const data = await callGemini(activeModel, prompt, GEMINI_TIMEOUT_MS, undefined, images);
      if (data.status && !['completed', 'COMPLETED'].includes(data.status)) throw Object.assign(new Error('Gemini status: ' + data.status), { status: data.status === 'failed' ? 503 : undefined });
      const text = extractInteractionText(data);
      if (!text) throw new Error('Gemini returned an empty response.');
      const html = enforceHyperFramesRoot(text, fmt[0], fmt[1]);
      if (!/data-composition-id=["']main["']/i.test(html)) throw new Error('Gemini did not return a valid composition.');
      console.log(`[Gemini] job=${jobId} attempt=${attempt} ms=${Date.now() - t0} ok`);
      return html;
    } catch (e) {
      lastError = e;
      console.error(`[Gemini] job=${jobId} attempt=${attempt} ms=${Date.now() - t0} status=${e.status || 'net'} ${String(e.message).slice(0, 200)}`);
      const bad = (e.status === 404 || e.status === 400) && /model|not found|not supported/i.test(String(e.message));
      const busy = [429, 503, 504].includes(e.status) || /high demand|overload/i.test(String(e.message));
      if (bad || busy) { const next = MODEL_FALLBACKS[(MODEL_FALLBACKS.indexOf(activeModel) + 1) % MODEL_FALLBACKS.length]; if (next !== activeModel) { activeModel = next; if (bad) { attempt--; continue; } } }
      if (!isRetryable(e) || attempt === MAX_GEMINI_ATTEMPTS) break;
      const d = retryDelayMs(e, attempt);
      setJob(jobId, { stage: 'gemini_retry', message: `Gemini مشغول. إعادة المحاولة ${attempt + 1}/${MAX_GEMINI_ATTEMPTS} بعد ${Math.ceil(d / 1000)} ثوانٍ…` });
      await wait(d);
    }
  }
  throw new Error(safeUserError(lastError));
}

/* ---------- GitHub ---------- */
const ghHeaders = () => ({ Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' });
const githubJson = async (url, o = {}, ms = GITHUB_TIMEOUT_MS) => readJson(await fetchWithTimeout(url, { ...o, headers: { ...ghHeaders(), ...(o.headers || {}) } }, ms));
const apiBase = () => `https://api.github.com/repos/${OWNER}/${REPO}`;
async function uploadFile(filePath, buf, jobId) {
  const enc = filePath.split('/').map(encodeURIComponent).join('/');
  await githubJson(`${apiBase()}/contents/${enc}`, { method: 'PUT', body: JSON.stringify({ message: `Video ${jobId}: ${filePath}`, content: buf.toString('base64'), branch: BRANCH }) }, UPLOAD_TIMEOUT_MS);
}
async function dispatchWorkflow(jobId, [w, h]) {
  const r = await fetchWithTimeout(`${apiBase()}/actions/workflows/render.yml/dispatches`, {
    method: 'POST', headers: ghHeaders(), body: JSON.stringify({ ref: BRANCH, inputs: { job_id: jobId, width: String(w), height: String(h), fps: '30' } })
  }, GITHUB_TIMEOUT_MS);
  if (r.status !== 204 && r.status !== 200) await readJson(r);
}

async function runScene(jobId, session, message, html, fmt) {
  try {
    const out = await generateHtml(buildPrompt(session, message, html, fmt), jobId, fmt, sessionImages(session));
    setJob(jobId, { stage: 'scene_ready', message: html ? 'تم تعديل المشهد.' : 'المشهد جاهز.', html: out, terminal: true });
  } catch (e) { setJob(jobId, { stage: 'failed', message: e.message, error: e.message, terminal: true }); }
}
async function runRender(jobId, session, html, fmt) {
  try {
    const used = session.assets.filter(a => html.includes(`assets/${a.name}`));
    setJob(jobId, { stage: 'upload', message: 'رفع المشهد إلى GitHub…' });
    await uploadFile(`scenes/${jobId}.html`, Buffer.from(html, 'utf8'), jobId);
    let i = 0;
    for (const a of used) {
      setJob(jobId, { stage: 'upload', message: `رفع الملفات ${++i}/${used.length}: ${a.original}` });
      await uploadFile(`scenes/${jobId}/assets/${a.name}`, await fs.promises.readFile(path.join(session.dir, a.name)), jobId);
    }
    setJob(jobId, { stage: 'dispatch', message: 'تشغيل محرك الرندر…' });
    await dispatchWorkflow(jobId, fmt);
    setJob(jobId, { stage: 'queued', message: 'قبل GitHub المهمة. ننتظر بدء التشغيل…', dispatchedAt: new Date().toISOString(), terminal: false, actionsUrl: `https://github.com/${OWNER}/${REPO}/actions` });
  } catch (e) { console.error('[Render]', e.message); setJob(jobId, { stage: 'failed', message: 'فشل الرفع إلى GitHub: ' + e.message, error: e.message, terminal: true }); }
}

async function getWorkflowProgress(job) {
  const runs = await githubJson(`${apiBase()}/actions/workflows/render.yml/runs?branch=${encodeURIComponent(BRANCH)}&event=workflow_dispatch&per_page=30`);
  const run = (runs.workflow_runs || []).find(r => (r.display_title || '').includes(job.jobId));
  if (!run) {
    const sec = job.dispatchedAt ? Math.floor((Date.now() - Date.parse(job.dispatchedAt)) / 1000) : 0;
    return { ...job, stage: 'queued', message: sec > 120 ? 'لم يظهر التشغيل في GitHub Actions بعد. افتح السجل وتحقق من الصلاحيات.' : 'ننتظر ظهور التشغيل في Actions…', actionsUrl: job.actionsUrl };
  }
  const jd = await githubJson(run.jobs_url);
  const steps = (jd.jobs || []).flatMap(j => j.steps || []);
  const active = steps.find(s => s.status === 'in_progress'), failed = steps.find(s => s.conclusion === 'failure');
  const done = run.status === 'completed';
  let stage = 'render', message = 'جارٍ إنتاج الفيديو…';
  if (done && run.conclusion === 'success') { stage = 'completed'; message = 'اكتمل الفيديو!'; }
  else if (done) { stage = 'failed'; message = failed ? `تعطلت خطوة: ${failed.name}. افتح سجل Actions لرؤية السبب.` : `انتهت المهمة بحالة: ${run.conclusion || 'غير معروفة'}`; }
  else if (['queued', 'waiting', 'requested', 'pending'].includes(run.status)) { stage = 'queued'; message = 'في قائمة انتظار GitHub…'; }
  else if (active) {
    const n = active.name.toLowerCase();
    if (n.includes('checkout')) { stage = 'checkout'; message = 'تجهيز الملفات…'; }
    else if (n.includes('node') || n.includes('initialize')) { stage = 'setup'; message = 'تجهيز بيئة التشغيل…'; }
    else if (n.includes('install')) { stage = 'install'; message = 'تثبيت أدوات الرندر…'; }
    else if (n.includes('check') || n.includes('lint')) { stage = 'check'; message = 'فحص تركيب المشهد…'; }
    else if (n.includes('render')) { stage = 'render'; message = 'يجري رندر الفيديو إطارًا بإطار…'; }
    else if (n.includes('upload')) { stage = 'upload_result'; message = 'تجهيز ملف MP4 للتحميل…'; }
  }
  return { ...job, stage, message, runId: run.id, actionsUrl: run.html_url, terminal: done, error: stage === 'failed' ? message : undefined };
}

/* ---------- routes ---------- */
app.get('/api/session/:sid', (req, res) => { try { res.json({ success: true, assets: getSession(cleanSid(req.params.sid)).assets.map(pub) }); } catch (e) { fail(res, e); } });

app.post('/api/upload', express.raw({ type: () => true, limit: MAX_UPLOAD }), async (req, res) => {
  try {
    const s = getSession(cleanSid(req.query.sid));
    const mime = String(req.headers['x-file-type'] || '');
    const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : null;
    if (!kind) throw Object.assign(new Error('نوع الملف غير مدعوم. ارفع صورة أو صوتًا أو فيديو.'), { code: 400 });
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw Object.assign(new Error('الملف فارغ.'), { code: 400 });
    if (s.assets.length >= 12) throw Object.assign(new Error('الحد الأقصى 12 ملفًا في الجلسة.'), { code: 400 });
    const original = String(req.query.name || 'file').slice(0, 80);
    const ext = (path.extname(original).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin').slice(0, 8);
    const name = `${kind}-${Date.now().toString(36)}${Math.floor(Math.random() * 99)}${ext}`;
    fs.mkdirSync(s.dir, { recursive: true });
    await fs.promises.writeFile(path.join(s.dir, name), req.body);
    const duration = Number(req.query.duration) > 0 ? Number(req.query.duration) : null;
    const asset = { name, kind, original, size: req.body.length, duration };
    s.assets.push(asset); saveMeta(s);
    res.json({ success: true, asset: pub(asset) });
  } catch (e) { fail(res, e.type === 'entity.too.large' ? Object.assign(e, { code: 413, message: 'الملف أكبر من 40 ميغابايت.' }) : e); }
});
app.delete('/api/assets/:sid/:name', (req, res) => {
  try {
    const s = getSession(cleanSid(req.params.sid)); const a = s.assets.find(x => x.name === req.params.name);
    if (a) { s.assets = s.assets.filter(x => x !== a); sessions.get(s.sid).assets = s.assets; fs.rmSync(path.join(s.dir, a.name), { force: true }); saveMeta(s); }
    res.json({ success: true });
  } catch (e) { fail(res, e); }
});
app.get('/api/assets/:sid/:name', (req, res) => {
  try {
    const s = getSession(cleanSid(req.params.sid));
    if (!s.assets.some(a => a.name === req.params.name)) return res.status(404).end();
    res.sendFile(req.params.name, { root: s.dir });
  } catch { res.status(404).end(); }
});

app.post('/api/thumbs', (req, res) => {
  try {
    const s = getSession(cleanSid(req.body?.sessionId)); const a = s.assets.find(x => x.name === req.body?.name);
    if (!a) throw Object.assign(new Error('الملف غير موجود.'), { code: 404 });
    const pre = 'data:image/jpeg;base64,';
    a.thumbs = (Array.isArray(req.body?.frames) ? req.body.frames : []).slice(0, 3).filter(f => typeof f === 'string' && f.startsWith(pre) && f.length < 220000).map(f => f.slice(pre.length));
    saveMeta(s); res.json({ success: true, count: a.thumbs.length });
  } catch (e) { fail(res, e); }
});

// Prompt mode: build a ready-to-paste prompt for any external AI (no Gemini call).
app.post('/api/prompt', (req, res) => {
  try {
    const s = getSession(cleanSid(req.body?.sessionId));
    const message = String(req.body?.message || '').trim();
    if (message.length < 2) throw Object.assign(new Error('اكتب رسالة أوضح.'), { code: 400 });
    const fmt = FORMATS[req.body?.format] || FORMATS['9:16'];
    const html = typeof req.body?.html === 'string' && req.body.html.includes('data-composition-id') ? req.body.html : '';
    res.json({ success: true, prompt: buildPrompt(s, message, html, fmt, true) });
  } catch (e) { fail(res, e); }
});

// Import HTML pasted from an external AI.
app.post('/api/import', (req, res) => {
  try {
    const fmt = FORMATS[req.body?.format] || FORMATS['9:16'];
    let raw = String(req.body?.html || '');
    const m = raw.match(/```(?:html)?\s*([\s\S]*?)```/i); if (m) raw = m[1];
    if (raw.trim().length < 40 || !/<[a-z][\s\S]*>/i.test(raw)) throw Object.assign(new Error('لم أجد كود HTML في النص الملصوق. انسخ رد الذكاء الاصطناعي كاملًا.'), { code: 400 });
    res.json({ success: true, html: enforceHyperFramesRoot(raw, fmt[0], fmt[1]) });
  } catch (e) { fail(res, e); }
});

app.post('/api/chat', (req, res) => {
  try {
    needEnv('GEMINI_API_KEY');
    const s = getSession(cleanSid(req.body?.sessionId));
    const message = String(req.body?.message || '').trim();
    if (message.length < 2) throw Object.assign(new Error('اكتب رسالة أوضح.'), { code: 400 });
    if (message.length > 2000) throw Object.assign(new Error('الرسالة طويلة (الحد 2000 حرف).'), { code: 400 });
    const fmt = FORMATS[req.body?.format] || FORMATS['9:16'];
    const html = typeof req.body?.html === 'string' && req.body.html.includes('data-composition-id') ? req.body.html : '';
    const jobId = newId();
    setJob(jobId, { type: 'scene', stage: 'gemini', message: 'جارٍ تصميم المشهد…', terminal: false });
    res.status(202).json({ success: true, jobId });
    runScene(jobId, s, message, html, fmt);
  } catch (e) { fail(res, e); }
});

app.post('/api/render', (req, res) => {
  try {
    needEnv('GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_REPO');
    const s = getSession(cleanSid(req.body?.sessionId));
    const html = String(req.body?.html || '');
    if (!html.includes('data-composition-id')) throw Object.assign(new Error('لا يوجد مشهد جاهز للرندر. أنشئ مشهدًا أولًا.'), { code: 400 });
    const fmt = FORMATS[req.body?.format] || FORMATS['9:16'];
    const jobId = newId();
    setJob(jobId, { type: 'render', stage: 'upload', message: 'بدء الرفع…', terminal: false });
    res.status(202).json({ success: true, jobId });
    runRender(jobId, s, html, fmt);
  } catch (e) { fail(res, e); }
});

app.get('/api/status/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'لم نعثر على هذه المهمة (ربما أُعيد تشغيل الخادم). أعد الطلب.' });
  try {
    if (job.type === 'render' && ['queued', 'checkout', 'setup', 'install', 'check', 'render', 'upload_result'].includes(job.stage)) {
      const latest = await getWorkflowProgress(job); setJob(job.jobId, latest); return res.json({ success: true, ...latest });
    }
    res.json({ success: true, ...job });
  } catch (e) { res.json({ success: true, ...job, pollingWarning: 'تعذر تحديث الحالة من GitHub للحظة؛ سنعاود المحاولة.' }); }
});

function extractFirstFileFromZip(b) {
  let e = b.length - 22; while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('zip');
  const cd = b.readUInt32LE(e + 16);
  if (b.readUInt32LE(cd) !== 0x02014b50) throw new Error('zip');
  const method = b.readUInt16LE(cd + 10), csize = b.readUInt32LE(cd + 20), nlen = b.readUInt16LE(cd + 28), local = b.readUInt32LE(cd + 42);
  const name = b.slice(cd + 46, cd + 46 + nlen).toString();
  const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
  const data = b.slice(start, start + csize);
  return { name, data: method === 8 ? zlib.inflateRawSync(data) : data };
}
app.get('/api/download/:jobId', async (req, res) => {
  try {
    const job = jobs.get(req.params.jobId);
    if (!job?.runId || job.stage !== 'completed') return res.status(404).send('الفيديو غير جاهز بعد.');
    const arts = await githubJson(`${apiBase()}/actions/runs/${job.runId}/artifacts`);
    const art = (arts.artifacts || []).find(a => a.name === `rendered-video-${job.jobId}`);
    if (!art) return res.status(404).send('لم يُعثر على ملف الفيديو في Artifacts.');
    const r = await fetchWithTimeout(art.archive_download_url, { headers: ghHeaders() }, 180_000);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const zip = Buffer.from(await r.arrayBuffer());
    try {
      const f = extractFirstFileFromZip(zip);
      res.set({ 'Content-Type': 'video/mp4', 'Content-Disposition': `attachment; filename="video-${job.jobId}.mp4"`, 'Content-Length': f.data.length }); return res.end(f.data);
    } catch { res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="video-${job.jobId}.zip"` }); return res.end(zip); }
  } catch (e) { res.status(502).send('تعذر تنزيل الفيديو: ' + e.message); }
});

app.get('/health', (_q, res) => res.json({ ok: true, model: activeModel }));
app.get('/api/diagnose', async (_q, res) => {
  const out = { env: { GEMINI_API_KEY: !!process.env.GEMINI_API_KEY, GITHUB_TOKEN: !!process.env.GITHUB_TOKEN, GITHUB_OWNER: OWNER || null, GITHUB_REPO: REPO || null, GITHUB_BRANCH: BRANCH, model: activeModel, geminiMode: GEMINI_API_MODE }, gemini: {}, github: null, workflow: null };
  for (const mode of ['generate', 'interactions']) {
    const t0 = Date.now();
    try { const d = await callGemini(activeModel, 'Reply with the single word: ok', 25_000, mode); out.gemini[mode] = { ok: true, ms: Date.now() - t0, text: extractInteractionText(d).slice(0, 40) }; }
    catch (e) { out.gemini[mode] = { ok: false, ms: Date.now() - t0, status: e.status || null, error: String(e.message).slice(0, 300) }; }
  }
  try {
    const r = await githubJson(apiBase()); out.github = { ok: true, repo: r.full_name, canPush: r.permissions?.push ?? 'unknown' };
    out.workflow = { ok: true, state: (await githubJson(`${apiBase()}/actions/workflows/render.yml`)).state };
  } catch (e) { out[out.github ? 'workflow' : 'github'] = { ok: false, status: e.status || null, error: String(e.message).slice(0, 300) }; }
  res.json(out);
});

app.listen(PORT, () => console.log(`AI Video Factory listening on port ${PORT}`));
