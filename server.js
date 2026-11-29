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
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }, ...images.flatMap(im => [{ text: `معاينة ${im.label}:` }, { inlineData: { mimeType: 'image/jpeg', data: im.data } }])] }], generationConfig: { thinkingConfig: { thinkingLevel: 'low' }, maxOutputTokens: 12000, responseMimeType: 'application/json' } })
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

function sessionImages(session) {
  const out = [];
  for (const a of session.assets) (a.thumbs || []).forEach((d, i) => out.push({ label: `assets/${a.name}${a.kind === 'video' ? ` (لقطة ${i + 1} من الفيديو)` : ''}`, data: d }));
  return out.slice(0, 9);
}
const pub = a => ({ name: a.name, kind: a.kind, original: a.original, size: a.size, duration: a.duration, hasThumbs: !!a.thumbs?.length });

/* ---------- scene spec (JSON) validation: the AI only describes, templates do the drawing ---------- */
const TYPES = ['title', 'bullets', 'media', 'stat', 'quote', 'split', 'outro'];
const TEXT_LIMITS = { kicker: 40, title: 90, subtitle: 120, caption: 120, value: 16, label: 80, sub: 100, text: 240, author: 60, cta: 40 };
const colorOr = (c, d) => (/^#[0-9a-f]{6}$/i.test(String(c || '')) ? String(c) : d);
const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
function extractJson(t) {
  t = String(t).trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/i); if (m) t = m[1];
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no json');
  return t.slice(a, b + 1);
}
function sanitizeSpec(input, session, fmtKey) {
  let raw = input;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(extractJson(raw)); } catch { throw Object.assign(new Error('الرد ليس JSON صالحًا للمشاهد.'), { status: 502, code: 400 }); }
  }
  if (raw?.spec) raw = raw.spec;
  const asset = p => session.assets.find(x => x.name === String(p || '').replace(/^.*assets\//, ''));
  const media = p => { const a = asset(p); return a && a.kind !== 'audio' ? { src: `assets/${a.name}`, kind: a.kind } : undefined; };
  const th = raw?.theme || {};
  const theme = { bg1: colorOr(th.bg1, '#0b1020'), bg2: colorOr(th.bg2, '#1d1a5c'), accent: colorOr(th.accent, '#ffb347'), text: colorOr(th.text, '#ffffff') };
  const scenes = []; let total = 0;
  for (const sc of (Array.isArray(raw?.scenes) ? raw.scenes : []).slice(0, 14)) {
    const type = String(sc?.type || '').toLowerCase(); if (!TYPES.includes(type)) continue;
    const duration = Math.round(Math.min(12, Math.max(1.5, Number(sc.duration) || 4)) * 10) / 10;
    if (total + duration > 90) break; total += duration;
    const o = { type, duration };
    for (const [k, n] of Object.entries(TEXT_LIMITS)) if (sc[k] != null && sc[k] !== '') o[k] = clip(sc[k], n);
    if (Array.isArray(sc.items)) o.items = sc.items.slice(0, 6).map(x => clip(x, 80)).filter(Boolean);
    if (sc.media) o.media = media(sc.media);
    if (['media', 'split'].includes(type) && !o.media) continue; // these need a real file
    o.volume = Math.min(1, Math.max(0, Number(sc.volume) || 0));
    scenes.push(o);
  }
  if (!scenes.length) throw Object.assign(new Error('لم يحتوِ الرد على مشاهد صالحة.'), { status: 502, code: 400 });
  const ma = asset(raw?.music?.src);
  const music = ma?.kind === 'audio' ? { src: `assets/${ma.name}`, volume: Math.min(1, Math.max(0, Number(raw.music.volume) || 0.35)) } : undefined;
  return { format: fmtKey, fps: 30, theme, music, scenes };
}

function buildPrompt(session, message, currentSpec, fmtKey, external = false) {
  const L = [
    `أنت مخرج فيديوهات سوشيال ميديا محترف. صمّم فيديو بنسبة ${fmtKey} عبر وصف JSON لمشاهد جاهزة (قوالب)، وليس كودًا. الفيديو سيُرسم تلقائيًا بحركات احترافية.`,
    'أعد JSON واحدًا بهذا الشكل بالضبط:',
    '{"theme":{"bg1":"#hex داكن","bg2":"#hex","accent":"#hex لافت","text":"#ffffff"},"music":{"src":"assets/..","volume":0.3},"scenes":[ ... ]}',
    'أنواع المشاهد (duration بالثواني من 2 إلى 8):',
    '1) {"type":"title","duration":4,"kicker":"عبارة صغيرة","title":"عنوان قوي","subtitle":"سطر داعم","media":"assets/.. (اختياري كخلفية)"}',
    '2) {"type":"bullets","duration":6,"title":"..","items":["..","..",".."]}  حتى 4 نقاط قصيرة',
    '3) {"type":"media","duration":5,"media":"assets/..","caption":"..","volume":0}  صورة أو فيديو بملء الشاشة (media إلزامي)',
    '4) {"type":"stat","duration":4,"value":"92%","label":"..","sub":".."}  رقم كبير متحرك',
    '5) {"type":"quote","duration":5,"text":"..","author":".."}',
    '6) {"type":"split","duration":5,"title":"..","text":"..","media":"assets/.."}  صورة/فيديو + نص (media إلزامي)',
    '7) {"type":"outro","duration":4,"title":"..","subtitle":"..","cta":"تابعنا"}',
    'القواعد: 5–8 مشاهد ومجموع 20–45 ثانية ما لم يحدد المستخدم غير ذلك. ابدأ بـ title وانهِ بـ outro. نصوص قصيرة وقوية بلغة المستخدم (عنوان 2–6 كلمات، نقطة ≤ 8 كلمات). ألوان متناسقة تناسب الموضوع (خلفيتان داكنتان غنيتان + لون تمييز لافت + نص فاتح). نوّع أنواع المشاهد ولا تكرر نفس النوع مرتين متتاليتين.'
  ];
  if (session.assets.length) {
    L.push('الملفات المرفوعة من المستخدم (استخدم المسارات كما هي بالضبط ولا تخترع غيرها، واستخدم كل صورة/فيديو في مشهد media أو split أو كخلفية title):');
    for (const a of session.assets) L.push(`- assets/${a.name} | ${{ image: 'صورة', video: 'فيديو', audio: 'صوت' }[a.kind]} | الاسم الأصلي: ${a.original}${a.duration ? ` | المدة: ${a.duration.toFixed(1)} ث` : ''}`);
    L.push('الصوت يوضع في music فقط (وليس كمشهد). اجعل مجموع مدة المشاهد قريبًا من مدة الصوت إن وُجد. للفيديو: volume من 0 إلى 1 لصوته الأصلي (الافتراضي 0).' + (external ? '' : ' صور معاينة للملفات مرفقة بهذه الرسالة؛ انظر لمحتواها واختر الألوان والنصوص المناسبة لها.'));
  }
  if (currentSpec) L.push('الفيديو الحالي (عدّله حسب الطلب مع الحفاظ على الباقي، وأعد الـ JSON كاملًا):', JSON.stringify(currentSpec), 'طلب التعديل: ' + message);
  else L.push('فكرة الفيديو: ' + message);
  L.push(external ? 'أعد الـ JSON فقط داخل كتلة واحدة ```json بلا أي شرح.' : 'أعد JSON فقط بلا Markdown أو شرح.');
  return L.join('\n');
}

async function generateSpec(prompt, jobId, session, fmtKey, images = []) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt++) {
    setJob(jobId, { stage: attempt === 1 ? 'gemini' : 'gemini_retry', attempt, message: attempt === 1 ? 'جارٍ تصميم المشهد…' : `إعادة المحاولة ${attempt}/${MAX_GEMINI_ATTEMPTS}…`, terminal: false });
    const t0 = Date.now();
    try {
      const data = await callGemini(activeModel, prompt, GEMINI_TIMEOUT_MS, undefined, images);
      if (data.status && !['completed', 'COMPLETED'].includes(data.status)) throw Object.assign(new Error('Gemini status: ' + data.status), { status: data.status === 'failed' ? 503 : undefined });
      const text = extractInteractionText(data);
      if (!text) throw new Error('Gemini returned an empty response.');
      const spec = sanitizeSpec(text, session, fmtKey);
      console.log(`[Gemini] job=${jobId} attempt=${attempt} ms=${Date.now() - t0} ok scenes=${spec.scenes.length}`);
      return spec;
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

async function runScene(jobId, session, message, spec, fmtKey) {
  try {
    const out = await generateSpec(buildPrompt(session, message, spec, fmtKey), jobId, session, fmtKey, sessionImages(session));
    setJob(jobId, { stage: 'scene_ready', message: spec ? 'تم تعديل الفيديو.' : 'المشاهد جاهزة.', spec: out, terminal: true });
  } catch (e) { setJob(jobId, { stage: 'failed', message: e.message, error: e.message, terminal: true }); }
}
async function runRender(jobId, session, spec, fmtKey) {
  try {
    const names = new Set(); spec.scenes.forEach(sc => sc.media && names.add(sc.media.src.replace('assets/', ''))); if (spec.music) names.add(spec.music.src.replace('assets/', ''));
    setJob(jobId, { stage: 'upload', message: 'رفع بيانات الفيديو إلى GitHub…' });
    await uploadFile(`scenes/${jobId}/props.json`, Buffer.from(JSON.stringify({ spec }), 'utf8'), jobId);
    let i = 0;
    for (const name of names) {
      const a = session.assets.find(x => x.name === name);
      setJob(jobId, { stage: 'upload', message: `رفع الملفات ${++i}/${names.size}: ${a?.original || name}` });
      await uploadFile(`scenes/${jobId}/assets/${name}`, await fs.promises.readFile(path.join(session.dir, name)), jobId);
    }
    setJob(jobId, { stage: 'dispatch', message: 'تشغيل محرك الرندر…' });
    await dispatchWorkflow(jobId, FORMATS[fmtKey]);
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

const fmtOf = v => (FORMATS[v] ? v : '9:16');
const specOf = (s, v, fk) => { try { return v ? sanitizeSpec(v, s, fk) : null; } catch { return null; } };

// Prompt mode: build a ready-to-paste prompt for any external AI (no Gemini call).
app.post('/api/prompt', (req, res) => {
  try {
    const s = getSession(cleanSid(req.body?.sessionId)); const fk = fmtOf(req.body?.format);
    const message = String(req.body?.message || '').trim();
    if (message.length < 2) throw Object.assign(new Error('اكتب رسالة أوضح.'), { code: 400 });
    res.json({ success: true, prompt: buildPrompt(s, message, specOf(s, req.body?.spec, fk), fk, true) });
  } catch (e) { fail(res, e); }
});

// Import JSON pasted from an external AI.
app.post('/api/import', (req, res) => {
  try {
    const s = getSession(cleanSid(req.body?.sessionId));
    res.json({ success: true, spec: sanitizeSpec(String(req.body?.text || ''), s, fmtOf(req.body?.format)) });
  } catch (e) { fail(res, e); }
});

app.post('/api/chat', (req, res) => {
  try {
    needEnv('GEMINI_API_KEY');
    const s = getSession(cleanSid(req.body?.sessionId)); const fk = fmtOf(req.body?.format);
    const message = String(req.body?.message || '').trim();
    if (message.length < 2) throw Object.assign(new Error('اكتب رسالة أوضح.'), { code: 400 });
    if (message.length > 2000) throw Object.assign(new Error('الرسالة طويلة (الحد 2000 حرف).'), { code: 400 });
    const jobId = newId();
    setJob(jobId, { type: 'scene', stage: 'gemini', message: 'جارٍ تصميم المشاهد…', terminal: false });
    res.status(202).json({ success: true, jobId });
    runScene(jobId, s, message, specOf(s, req.body?.spec, fk), fk);
  } catch (e) { fail(res, e); }
});

app.post('/api/render', (req, res) => {
  try {
    needEnv('GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_REPO');
    const s = getSession(cleanSid(req.body?.sessionId)); const fk = fmtOf(req.body?.format);
    const spec = sanitizeSpec(req.body?.spec, s, fk);
    const jobId = newId();
    setJob(jobId, { type: 'render', stage: 'upload', message: 'بدء الرفع…', terminal: false });
    res.status(202).json({ success: true, jobId });
    runRender(jobId, s, spec, fk);
  } catch (e) { fail(res, e); }
});

app.get('/scenes.js', (_q, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'shared', 'scenes.js')));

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
