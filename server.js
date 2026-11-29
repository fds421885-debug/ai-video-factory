import express from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api', (_q, r, n) => { r.set('Cache-Control', 'no-store'); n(); });
app.use(express.static(path.join(__dirname, 'public'), { etag: true, maxAge: 0 }));

const PORT = process.env.PORT || 3000;
const OWNER = process.env.GITHUB_OWNER, REPO = process.env.GITHUB_REPO;
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';
const MODEL_FALLBACKS = [GEMINI_MODEL, 'gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gemini-4-neon'].filter((m, i, a) => a.indexOf(m) === i);
let activeModel = GEMINI_MODEL;
const GEMINI_TIMEOUT_MS = 120_000, GITHUB_TIMEOUT_MS = 20_000, UPLOAD_TIMEOUT_MS = 180_000;
const MAX_GEMINI_ATTEMPTS = 4, MAX_UPLOAD = 100 * 1024 * 1024;
const FORMATS = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };
const UPLOAD_DIR = path.join(os.tmpdir(), 'avf-uploads');
const jobs = new Map(), sessions = new Map();

function getAi() {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY || '',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
  });
}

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
function isQuotaError(e) {
  const st = e?.status, msg = String(e?.message || '');
  return st === 429 || /resource_exhausted|quota|rate.?limit|daily.?limit|exceeded|limit reached|billing/i.test(msg);
}
function safeUserError(e) {
  const st = e?.status, msg = String(e?.message || '');
  if (st === 401 || st === 403) return 'رفض Gemini الطلب. تحقق من صلاحية GEMINI_API_KEY.';
  if (st === 400) return 'Gemini رفض الطلب: ' + msg.slice(0, 180);
  if (isQuotaError(e)) return 'انتهت حدود / حصة الذكاء الاصطناعي (AI Quota / Rate Limit). انتظر قليلًا أو استخدم «📋 وضع البرومبت» مجانًا فورًا دون توقف.';
  if ([503, 504].includes(st) || /high demand|overload|unavailable/i.test(msg)) return 'خدمة Gemini مزدحمة حاليًا. انتظر قليلًا ثم أعد المحاولة.';
  if (['TimeoutError', 'AbortError'].includes(e?.name) || /timeout|timed out/i.test(msg)) return 'استغرق Gemini وقتًا أطول من المهلة. أعد المحاولة بعد قليل.';
  if (e?.name === 'TypeError' || /fetch failed|network|ENOTFOUND|ECONN/i.test(msg)) return 'تعذر الاتصال بـ Gemini مؤقتًا.';
  return msg || 'حدث خطأ غير معروف أثناء إنشاء المشهد.';
}
function isRetryable(e) {
  if (isQuotaError(e) && e?.status === 429) return false;
  return [408, 425, 500, 502, 503, 504].includes(e?.status) || ['TimeoutError', 'AbortError', 'TypeError'].includes(e?.name) ||
    /high demand|overload|temporarily unavailable|fetch failed|ECONNRESET|ETIMEDOUT/i.test(String(e?.message || ''));
}
const retryDelayMs = (e, a) => { const ra = Number(e?.retryAfter); return (Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 15000) : (a === 1 ? 2000 : 4500)) + Math.floor(Math.random() * 600); };

async function callGemini(model, text, timeoutMs, images = [], useMediumThinking = true) {
  const ai = getAi();
  const parts = [{ text }];
  for (const im of images) {
    if (im.fileUri) {
      parts.push({ text: `الملف ${im.label}:` }, { fileData: { mimeType: im.mime, fileUri: im.fileUri } });
    } else if (im.data) {
      parts.push({ text: `معاينة ${im.label}:` }, { inlineData: { mimeType: 'image/jpeg', data: im.data } });
    }
  }
  const config = {
    responseMimeType: 'application/json',
    abortSignal: AbortSignal.timeout(timeoutMs)
  };
  if (/^gemini-4-/i.test(model)) {
    config.thinkingConfig = { thinkingLevel: useMediumThinking ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW };
  }
  const res = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config
  });
  return res.text || '';
}

function sessionImages(session) {
  const out = [];
  for (const a of session.assets) {
    (a.thumbs || []).forEach((d, i) => out.push({
      label: `assets/${a.name}${a.kind === 'video' ? ` (لقطة ${i + 1} من الفيديو)` : ''}`,
      data: d
    }));
  }
  return out.slice(0, 16);
}
const pub = a => ({ name: a.name, kind: a.kind, original: a.original, size: a.size, duration: a.duration, hasThumbs: !!a.thumbs?.length });

/* ---------- Spec Sanitizer (Custom Multi-Layer Compositor + Legacy Fallback) ---------- */
const LEGACY_TYPES = ['title', 'bullets', 'media', 'stat', 'quote', 'split', 'outro', 'clip'];
const TRANS = ['cut', 'fade', 'slide', 'slideLeft', 'slideRight', 'slideUp', 'zoom', 'zoomOut', 'wipe', 'flash', 'blurFade'];
const GRADES = ['none', 'cinematic', 'warm', 'cool', 'bw', 'vintage', 'moody', 'vibrant'];
const CAP_STYLES = ['doc', 'viral', 'minimal', 'bold', 'karaoke'];
const SFX = ['whoosh', 'swoosh', 'boom', 'hit', 'riser', 'pop', 'chime', 'shutter'];
const ENTERS = ['none', 'fade', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'scale', 'zoomOut', 'clipReveal', 'blurIn'];
const EXITS = ['none', 'fade', 'slideUp', 'slideDown', 'scale'];
const KEN_BURNS = ['zoomIn', 'zoomOut', 'panLeft', 'panRight', 'panUp', 'panDown'];
const SHAPES = ['rect', 'circle', 'pill', 'line', 'divider', 'glass', 'glow', 'grid', 'dots', 'particles', 'lightLeak', 'lowerThird'];
const SVG_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'g']);

const colorOr = (c, d) => (/^(#[0-9a-f]{3,8}|rgba?\([^)]+\))$/i.test(String(c || '').trim()) ? String(c).trim() : d);
const safeFill = (c, d) => {
  const s = String(c || '').trim();
  if (!s) return d;
  if (/^(#[0-9a-f]{3,8}|rgba?\([^)]+\)|linear-gradient\([^;{}]+\)|radial-gradient\([^;{}]+\))$/i.test(s)) return s;
  return d;
};
const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const r1 = x => Math.round(x * 10) / 10;
const r2 = x => Math.round(x * 100) / 100;
const lim = (x, a, b) => Math.min(b, Math.max(a, x));
const numOr = (v, d) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

function extractJson(t) {
  t = String(t).trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/i); if (m) t = m[1];
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no json');
  return t.slice(a, b + 1);
}

function sanitizeSvgEl(el, depth = 0) {
  if (!el || depth > 3 || !SVG_TAGS.has(el.tag)) return null;
  const out = { tag: el.tag };
  for (const k of ['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2', 'points', 'transform']) {
    if (el[k] !== undefined && el[k] !== null) out[k] = String(el[k]).slice(0, 1200);
  }
  for (const k of ['fill', 'stroke']) {
    if (el[k] !== undefined) out[k] = el[k] === 'none' || el[k] === 'ACCENT' || el[k] === 'TEXT' ? el[k] : colorOr(el[k], '#ffffff');
  }
  for (const k of ['strokeWidth', 'opacity']) {
    if (el[k] !== undefined && Number.isFinite(Number(el[k]))) out[k] = Number(el[k]);
  }
  if (['round', 'butt', 'square'].includes(el.strokeLinecap)) out.strokeLinecap = el.strokeLinecap;
  if (['round', 'miter', 'bevel'].includes(el.strokeLinejoin)) out.strokeLinejoin = el.strokeLinejoin;
  if (el.strokeDasharray) out.strokeDasharray = String(el.strokeDasharray).slice(0, 40);
  if (el.animateDraw) out.animateDraw = true;
  if (Array.isArray(el.children)) out.children = el.children.slice(0, 24).map(c => sanitizeSvgEl(c, depth + 1)).filter(Boolean);
  return out;
}

function sanitizeLayer(l, session, hasNarration, sceneDur) {
  if (!l || typeof l !== 'object') return null;
  const kind = String(l.kind || '').toLowerCase();
  const asset = p => session.assets.find(x => x.name === String(p || '').replace(/^.*assets\//, ''));
  const base = {
    kind,
    x: lim(numOr(l.x, 0), -50, 120),
    y: lim(numOr(l.y, 0), -50, 120),
    w: lim(numOr(l.w, 100), 1, 200),
    ...(l.h !== undefined && l.h !== null ? { h: lim(numOr(l.h, 100), 1, 200) } : {}),
    ...(l.anchor === 'center' ? { anchor: 'center' } : {}),
    ...(l.z !== undefined ? { z: lim(numOr(l.z, 0), -10, 50) } : {}),
    ...(l.opacity !== undefined ? { opacity: lim(numOr(l.opacity, 1), 0, 1) } : {}),
    ...(l.radius !== undefined ? { radius: lim(numOr(l.radius, 0), 0, 999) } : {}),
    ...(l.rotate !== undefined ? { rotate: lim(numOr(l.rotate, 0), -360, 360) } : {}),
    ...(l.blur !== undefined ? { blur: lim(numOr(l.blur, 0), 0, 60) } : {}),
    ...(l.shadow ? { shadow: l.shadow === true ? true : clip(l.shadow, 80) } : {}),
    ...(['normal', 'screen', 'overlay', 'multiply', 'soft-light'].includes(l.blend) ? { blend: l.blend } : {})
  };
  if (l.border && typeof l.border === 'object') {
    base.border = { width: lim(numOr(l.border.width, 2), 1, 20), color: colorOr(l.border.color, 'rgba(255,255,255,.2)') };
  }
  if (l.enter && typeof l.enter === 'object') {
    base.enter = {
      type: ENTERS.includes(l.enter.type) ? l.enter.type : 'fade',
      delay: lim(numOr(l.enter.delay, 0), 0, sceneDur),
      duration: lim(numOr(l.enter.duration, 0.4), 0.05, 5)
    };
  }
  if (l.exit && typeof l.exit === 'object') {
    base.exit = {
      type: EXITS.includes(l.exit.type) ? l.exit.type : 'none',
      duration: lim(numOr(l.exit.duration, 0.25), 0.05, 3)
    };
  }
  if (l.motion && typeof l.motion === 'object') {
    const m = {};
    for (const k of ['zoomFrom', 'zoomTo', 'panXFrom', 'panXTo', 'panYFrom', 'panYTo', 'rotateFrom', 'rotateTo', 'floatAmp', 'floatSpeed']) {
      if (l.motion[k] !== undefined && Number.isFinite(Number(l.motion[k]))) m[k] = lim(Number(l.motion[k]), -400, 400);
    }
    if (Object.keys(m).length) base.motion = m;
  }

  if (kind === 'media') {
    const a = asset(l.src || l.media);
    if (!a || a.kind === 'audio') return null;
    const rate = lim(numOr(l.rate, 1), 0.25, 4);
    let from = Math.max(0, numOr(l.from, 0));
    if (a.kind === 'video' && a.duration && from >= a.duration - 0.3) from = Math.max(0, a.duration - 1);
    const defaultVol = hasNarration ? 0.25 : 1;
    const vol = (l.volume !== undefined && l.volume !== null && l.volume !== '') ? lim(Number(l.volume), 0, 1) : defaultVol;
    return {
      ...base,
      src: `assets/${a.name}`,
      mediaKind: a.kind,
      fit: ['cover', 'contain', 'blur-fill'].includes(l.fit) ? l.fit : 'cover',
      pos: clip(l.pos || 'center', 30),
      from: r1(from),
      rate,
      volume: vol,
      ...(KEN_BURNS.includes(l.kenBurns) ? { kenBurns: l.kenBurns } : {}),
      ...(['bottom', 'top', 'both', 'radial', 'full'].includes(l.overlayGrad) ? { overlayGrad: l.overlayGrad } : {})
    };
  }
  if (kind === 'text') {
    const text = clip(l.text, 400);
    if (!text) return null;
    return {
      ...base,
      text,
      ...(l.highlight ? { highlight: clip(l.highlight, 80) } : {}),
      ...(l.highlightColor ? { highlightColor: colorOr(l.highlightColor, '#ffb347') } : {}),
      anim: ['wordPop', 'wordSlide', 'lineReveal', 'fadeUp', 'typewriter', 'counter', 'scaleIn', 'static'].includes(l.anim) ? l.anim : 'fadeUp',
      fontSize: lim(numOr(l.fontSize, 58), 16, 260),
      weight: lim(numOr(l.weight, 800), 300, 900),
      color: colorOr(l.color, '#ffffff'),
      ...(Array.isArray(l.gradient) && l.gradient.length >= 2 ? { gradient: [colorOr(l.gradient[0], '#ffffff'), colorOr(l.gradient[1], '#ffb347')] } : {}),
      align: ['center', 'right', 'left'].includes(l.align) ? l.align : 'center',
      dir: ['rtl', 'ltr', 'auto'].includes(l.dir) ? l.dir : 'rtl',
      lineHeight: lim(numOr(l.lineHeight, 1.38), 0.9, 2.4),
      ...(l.stroke ? { stroke: { width: lim(numOr(l.stroke.width, 2), 0.5, 10), color: colorOr(l.stroke.color, '#000000') } } : {}),
      ...(l.bg ? { bg: safeFill(l.bg, 'rgba(0,0,0,.6)') } : {}),
      ...(l.padX !== undefined ? { padX: lim(numOr(l.padX, 26), 0, 120) } : {}),
      ...(l.padY !== undefined ? { padY: lim(numOr(l.padY, 14), 0, 120) } : {}),
      ...(l.stagger !== undefined ? { stagger: lim(numOr(l.stagger, 3), 1, 15) } : {})
    };
  }
  if (kind === 'shape') {
    return {
      ...base,
      shape: SHAPES.includes(l.shape) ? l.shape : 'rect',
      fill: safeFill(l.fill, 'rgba(255,255,255,.1)'),
      ...(l.accent ? { accent: colorOr(l.accent, '#ffb347') } : {}),
      ...(l.title ? { title: clip(l.title, 80) } : {}),
      ...(l.subtitle ? { subtitle: clip(l.subtitle, 100) } : {}),
      ...(l.count !== undefined ? { count: lim(numOr(l.count, 14), 4, 30) } : {}),
      ...(l.drawProgress !== undefined ? { drawProgress: !!l.drawProgress } : {})
    };
  }
  if (kind === 'svg') {
    const elements = (Array.isArray(l.elements) ? l.elements : []).slice(0, 32).map(el => sanitizeSvgEl(el)).filter(Boolean);
    if (!elements.length) return null;
    return {
      ...base,
      viewBox: clip(l.viewBox || '0 0 200 200', 40),
      ...(l.drawDuration !== undefined ? { drawDuration: lim(numOr(l.drawDuration, 0.9), 0.1, 6) } : {}),
      elements
    };
  }
  if (kind === 'list') {
    const items = (Array.isArray(l.items) ? l.items : []).slice(0, 7).map(it => {
      if (typeof it === 'string') return { text: clip(it, 110) };
      if (it && typeof it === 'object' && it.text) return { text: clip(it.text, 110), ...(it.icon ? { icon: clip(it.icon, 6) } : {}), ...(it.value ? { value: clip(it.value, 20) } : {}) };
      return null;
    }).filter(Boolean);
    if (!items.length) return null;
    return {
      ...base,
      items,
      layout: ['cards', 'minimal', 'vertical'].includes(l.layout) ? l.layout : 'cards',
      fontSize: lim(numOr(l.fontSize, 46), 20, 90),
      gap: lim(numOr(l.gap, 22), 6, 80),
      ...(l.cardBg ? { cardBg: safeFill(l.cardBg, 'rgba(255,255,255,.09)') } : {}),
      ...(l.cardBorder ? { cardBorder: colorOr(l.cardBorder, 'rgba(255,255,255,.15)') } : {}),
      ...(l.color ? { color: colorOr(l.color, '#ffffff') } : {})
    };
  }
  if (kind === 'stat') {
    const value = clip(l.value, 24);
    if (!value) return null;
    return {
      ...base,
      value,
      ...(l.label ? { label: clip(l.label, 90) } : {}),
      ...(l.sub ? { sub: clip(l.sub, 110) } : {}),
      variant: ['ring', 'bigNumber'].includes(l.variant) ? l.variant : 'ring',
      ...(l.fontSize ? { fontSize: lim(numOr(l.fontSize, 150), 40, 260) } : {}),
      ...(l.color ? { color: colorOr(l.color, '#ffffff') } : {})
    };
  }
  return null;
}

function sanitizeSpec(input, session, fmtKey, sceneImages = null) {
  let raw = input;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(extractJson(raw)); } catch { throw Object.assign(new Error('الرد ليس JSON صالحًا للمشاهد.'), { status: 502, code: 400 }); }
  }
  if (raw?.spec) raw = raw.spec;
  const asset = p => session.assets.find(x => x.name === String(p || '').replace(/^.*assets\//, ''));
  const media = p => { const a = asset(p); return a && a.kind !== 'audio' ? { src: `assets/${a.name}`, kind: a.kind } : undefined; };
  const th = raw?.theme || {};
  const theme = {
    bg1: colorOr(th.bg1, '#070b14'),
    bg2: colorOr(th.bg2, '#0f1626'),
    accent: colorOr(th.accent, '#22d3ee'),
    accent2: colorOr(th.accent2, '#7c5cff'),
    text: colorOr(th.text, '#eef2fb')
  };
  const na = asset(raw?.narration?.src);
  const narration = na?.kind === 'audio' ? {
    src: `assets/${na.name}`,
    volume: lim(numOr(raw.narration.volume, 1), 0, 1),
    from: Math.max(0, numOr(raw.narration.from, 0))
  } : undefined;
  const cap = (session.assets.some(x => x.kind === 'video') || narration) ? 900 : 120;
  const scenes = []; let total = 0;

  for (const sc of (Array.isArray(raw?.scenes) ? raw.scenes : []).slice(0, 160)) {
    if (!sc || typeof sc !== 'object') continue;
    let dur = numOr(sc.duration, 4);

    if (Array.isArray(sc.layers) && sc.layers.length) {
      const layers = sc.layers.slice(0, 28).map(l => sanitizeLayer(l, session, !!narration, dur)).filter(Boolean);
      if (!layers.length) continue;

      for (const l of layers) {
        if (l.kind === 'media' && l.mediaKind === 'video') {
          const a = asset(l.src);
          if (a?.duration) dur = Math.min(dur, Math.max(0.8, (a.duration - (l.from || 0)) / (l.rate || 1)));
        }
      }
      dur = r1(lim(dur, 0.6, 120));
      if (total + dur > cap) break;
      total += dur;

      const outScene = {
        duration: dur,
        ...(TRANS.includes(sc.transition) ? { transition: sc.transition } : {}),
        ...(GRADES.includes(sc.grade) ? { grade: sc.grade } : {}),
        layers
      };
      if (sc.bg && typeof sc.bg === 'object') {
        outScene.bg = {
          type: ['solid', 'linear', 'radial', 'mesh', 'none'].includes(sc.bg.type) ? sc.bg.type : 'mesh',
          ...(Array.isArray(sc.bg.colors) ? { colors: sc.bg.colors.slice(0, 3).map(c => colorOr(c, theme.bg1)) } : {}),
          ...(sc.bg.angle !== undefined ? { angle: numOr(sc.bg.angle, 135) } : {}),
          ...(sc.bg.animated !== undefined ? { animated: !!sc.bg.animated } : {})
        };
      }
      scenes.push(outScene);
      continue;
    }

    // Legacy template fallback
    let type = String(sc.type || '').toLowerCase();
    if (!LEGACY_TYPES.includes(type)) continue;
    const o = { type, duration: 4 };
    const TEXT_LIMITS = { kicker: 40, title: 90, subtitle: 120, caption: 120, value: 16, label: 80, sub: 100, text: 240, author: 60, cta: 40 };
    for (const [k, n] of Object.entries(TEXT_LIMITS)) if (sc[k] != null && sc[k] !== '') o[k] = clip(sc[k], n);
    if (Array.isArray(sc.items)) o.items = sc.items.slice(0, 6).map(x => clip(x, 80)).filter(Boolean);
    if (sc.media) o.media = media(sc.media);
    if (type === 'clip') {
      if (o.media?.kind !== 'video') { if (o.media) { o.type = type = 'media'; } else continue; }
      else {
        const a = asset(sc.media); let from = Math.max(0, numOr(sc.from, 0)); const speed = lim(numOr(sc.speed, 1), 0.25, 4);
        if (a?.duration) { if (from >= a.duration - 0.3) from = Math.max(0, a.duration - 1); dur = Math.min(dur, (a.duration - from) / speed); }
        o.from = r1(from); o.speed = speed;
      }
    }
    if (['media', 'split'].includes(type) && !o.media) continue;
    o.duration = r1(lim(dur, type === 'clip' ? 0.5 : 1.5, type === 'clip' ? 120 : 12));
    if (total + o.duration > cap) break; total += o.duration;
    if (TRANS.includes(sc.transition)) o.transition = sc.transition;
    const defaultVol = narration ? 0.25 : 1;
    o.volume = (sc.volume !== undefined && sc.volume !== null && sc.volume !== '') ? lim(Number(sc.volume), 0, 1) : defaultVol;
    scenes.push(o);
  }

  if (!scenes.length) throw Object.assign(new Error('لم يحتوِ الرد على مشاهد صالحة.'), { status: 502, code: 400 });

  // Inject user-assigned per-scene images if not already present in that scene
  if (sceneImages && typeof sceneImages === 'object') {
    for (const [idxStr, rawSrc] of Object.entries(sceneImages)) {
      const idx = Number(idxStr);
      const a = asset(rawSrc);
      if (!Number.isInteger(idx) || idx < 0 || idx >= scenes.length || !a || a.kind === 'audio') continue;
      const sc = scenes[idx];
      const targetSrc = `assets/${a.name}`;
      if (Array.isArray(sc.layers)) {
        const hasIt = sc.layers.some(l => l.kind === 'media' && l.src === targetSrc);
        if (!hasIt) {
          const mediaLayer = {
            kind: 'media', src: targetSrc, mediaKind: a.kind,
            x: 10, y: 14, w: 80, h: 48, fit: 'cover', pos: 'center',
            radius: 24, shadow: true, kenBurns: 'zoomIn',
            border: { width: 2, color: theme.accent },
            enter: { type: 'scale', delay: 0.1, duration: 0.4 }
          };
          const firstTextIdx = sc.layers.findIndex(l => ['text', 'stat', 'list'].includes(l.kind));
          if (firstTextIdx >= 0) sc.layers.splice(firstTextIdx, 0, mediaLayer);
          else sc.layers.push(mediaLayer);
        }
      }
    }
  }

  const ma = asset(raw?.music?.src);
  const music = ma?.kind === 'audio' ? {
    src: `assets/${ma.name}`,
    volume: lim(numOr(raw.music.volume, 0.25), 0, 1),
    fadeIn: lim(numOr(raw.music.fadeIn, 0.6), 0, 5),
    fadeOut: lim(numOr(raw.music.fadeOut, 1.0), 0, 5),
    ducking: raw.music.ducking !== false
  } : undefined;

  const captions = (Array.isArray(raw?.captions) ? raw.captions : []).slice(0, 2000)
    .map(c => ({
      from: r2(Math.max(0, numOr(c?.from, 0))),
      to: r2(numOr(c?.to, 0)),
      text: clip(c?.text, 120),
      ...(c?.highlight ? { highlight: clip(c.highlight, 60) } : {})
    }))
    .filter(c => c.text && c.to > c.from && c.from < total)
    .map(c => ({ ...c, to: Math.min(c.to, r2(total)) }));

  const sfx = (Array.isArray(raw?.sfx) ? raw.sfx : []).slice(0, 60)
    .filter(x => SFX.includes(x?.kind) && Number(x.at) >= 0 && Number(x.at) < total)
    .map(x => ({ at: r2(Number(x.at)), kind: x.kind, volume: lim(numOr(x.volume, 0.24), 0.05, 0.7) }));

  const overlay = {};
  if (raw?.overlay && typeof raw.overlay === 'object') {
    if (raw.overlay.grain) overlay.grain = typeof raw.overlay.grain === 'number' ? lim(raw.overlay.grain, 0.01, 0.2) : 0.05;
    if (raw.overlay.vignette) overlay.vignette = typeof raw.overlay.vignette === 'number' ? lim(raw.overlay.vignette, 0.1, 0.75) : 0.32;
    if (raw.overlay.letterbox) overlay.letterbox = true;
    if (raw.overlay.progressBar) overlay.progressBar = typeof raw.overlay.progressBar === 'object'
      ? { color: colorOr(raw.overlay.progressBar.color, theme.accent), height: lim(numOr(raw.overlay.progressBar.height, 6), 3, 14), position: raw.overlay.progressBar.position === 'bottom' ? 'bottom' : 'top' }
      : true;
  }

  return {
    format: fmtKey,
    fps: 30,
    theme,
    grade: GRADES.includes(raw?.grade) ? raw.grade : 'none',
    captionStyle: CAP_STYLES.includes(raw?.captionStyle) ? raw.captionStyle : 'doc',
    ...(Object.keys(overlay).length ? { overlay } : {}),
    music,
    narration,
    captions,
    sfx,
    scenes
  };
}

function collectSpecAssets(spec) {
  const names = new Set();
  for (const sc of spec.scenes || []) {
    if (sc.media?.src) names.add(sc.media.src.replace('assets/', ''));
    for (const l of sc.layers || []) {
      if (l.kind === 'media' && l.src) names.add(l.src.replace('assets/', ''));
    }
  }
  if (spec.music?.src) names.add(spec.music.src.replace('assets/', ''));
  if (spec.narration?.src) names.add(spec.narration.src.replace('assets/', ''));
  return names;
}

/* ---------- Studio-Grade Procedural DSP Sound Effects ---------- */
function createPinkNoise(seed = 1337) {
  let s = seed >>> 0;
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    const white = (s / 4294967296) * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
    return pink;
  };
}

function createBiquad() {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return (x, type, fc, q, sr) => {
    const w0 = 2 * Math.PI * Math.min(sr * 0.45, Math.max(20, fc)) / sr;
    const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
    const cosw = Math.cos(w0);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'bandpass') {
      b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
    } else {
      b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = (1 - cosw) / 2; a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
    }
    const y = (b0 / a0) * x + (b1 / a0) * x1 + (b2 / a0) * x2 - (a1 / a0) * y1 - (a2 / a0) * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  };
}

function synthSfx(kind) {
  const sr = 44100;
  const durs = { whoosh: 0.55, swoosh: 0.32, boom: 0.95, hit: 0.75, riser: 1.75, pop: 0.14, chime: 0.9, shutter: 0.18 };
  const dur = durs[kind] || 0.5;
  const n = Math.floor(sr * dur);
  const out = new Float32Array(n);
  const pink = createPinkNoise(kind.charCodeAt(0) * 997 + 42);
  const f1 = createBiquad(), f2 = createBiquad();
  let ph1 = 0, ph2 = 0, ph3 = 0;

  for (let i = 0; i < n; i++) {
    const t = i / sr, k = t / dur;
    const fadeIn = Math.min(1, t / 0.012);
    const fadeOut = Math.min(1, (dur - t) / 0.025);
    const safeEnv = fadeIn * fadeOut;
    let s = 0;

    if (kind === 'whoosh') {
      // Smooth dual-stage airy cinema whoosh + warm sub air
      const bell = Math.pow(Math.sin(Math.PI * k), 1.6);
      const fc = 180 + 1350 * Math.pow(Math.sin(Math.PI * k), 1.4);
      const air = f2(f1(pink(), 'bandpass', fc, 1.15, sr), 'lowpass', 2600, 0.7, sr);
      ph1 += 2 * Math.PI * (65 + 40 * bell) / sr;
      s = (air * 1.4 + Math.sin(ph1) * 0.14) * bell;
    } else if (kind === 'swoosh') {
      // Fast whip-pan transition sweep
      const env = Math.sin(Math.PI * Math.pow(k, 0.65));
      const fc = 2100 * Math.exp(-3.6 * k) + 220;
      const air = f1(pink(), 'bandpass', fc, 1.35, sr);
      s = air * env * 1.5;
    } else if (kind === 'boom' || kind === 'hit') {
      // Warm cinematic sub drop + soft low-mid transient thump (zero harsh static)
      const fSub = 38 + (kind === 'hit' ? 78 : 68) * Math.exp(-34 * t);
      ph1 += 2 * Math.PI * fSub / sr;
      ph2 += 2 * Math.PI * (fSub * 2) / sr;
      const sub = (Math.sin(ph1) * 0.85 + Math.sin(ph2) * 0.16) * Math.exp((kind === 'hit' ? -4.8 : -3.4) * t);
      const thump = f1(pink(), 'bandpass', 140, 1.2, sr) * Math.exp(-26 * t) * 0.8;
      s = sub + thump;
    } else if (kind === 'riser') {
      // Breathy atmospheric air swell + warm fifth harmonic shimmer
      const env = Math.pow(k, 1.85) * (k > 0.92 ? (1 - k) / 0.08 : 1);
      const fc = 220 + 2400 * k * k;
      const air = f1(pink(), 'lowpass', fc, 0.9, sr) * 0.85;
      ph1 += 2 * Math.PI * (196 + 98 * k * 0.25) / sr;
      ph2 += 2 * Math.PI * (294 + 147 * k * 0.25) / sr;
      const pad = f2((Math.sin(ph1) + Math.sin(ph2) * 0.6) * 0.22, 'lowpass', 1100, 0.7, sr);
      s = (air + pad) * env;
    } else if (kind === 'pop') {
      // Clean tactile woody bubble pop
      const fp = 150 + 280 * Math.exp(-95 * t);
      ph1 += 2 * Math.PI * fp / sr;
      s = Math.sin(ph1) * Math.exp(-32 * t) * 0.9;
    } else if (kind === 'chime') {
      // Warm Rhodes-like editorial bell
      ph1 += 2 * Math.PI * 523.25 / sr;
      ph2 += 2 * Math.PI * 1046.5 / sr;
      ph3 += 2 * Math.PI * 783.99 / sr;
      const raw = Math.sin(ph1) * Math.exp(-4.2 * t) * 0.7 + Math.sin(ph2) * Math.exp(-9 * t) * 0.22 + Math.sin(ph3) * Math.exp(-5.5 * t) * 0.25;
      s = f1(raw, 'lowpass', 2400, 0.7, sr);
    } else {
      // Crisp double-click camera shutter
      const c1 = Math.exp(-Math.pow((t - 0.015) / 0.008, 2));
      const c2 = Math.exp(-Math.pow((t - 0.075) / 0.009, 2)) * 0.75;
      s = f1(pink(), 'bandpass', 1900, 1.6, sr) * (c1 + c2) * 2.2;
    }
    out[i] = Math.tanh(s * 1.15) * safeEnv;
  }

  let peak = 0; for (const v of out) peak = Math.max(peak, Math.abs(v));
  const norm = peak > 0 ? 0.68 / peak : 1;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(lim(out[i] * norm, -1, 1) * 32767), 44 + i * 2);
  return buf;
}
const sfxCache = {};
const sfxBuf = k => (sfxCache[k] ||= synthSfx(k));

/* ---------- minimal ZIP writer (for Remotion Studio export) ---------- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function makeZip(files) {
  const parts = [], cds = []; let off = 0;
  for (const f of files) {
    const nm = Buffer.from(f.name), crc = crc32(f.data), lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(33, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(f.data.length, 18); lh.writeUInt32LE(f.data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(33, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(f.data.length, 20); cd.writeUInt32LE(f.data.length, 24); cd.writeUInt16LE(nm.length, 28); cd.writeUInt32LE(off, 42);
    parts.push(lh, nm, f.data); cds.push(cd, nm); off += 30 + nm.length + f.data.length;
  }
  const cdBuf = Buffer.concat(cds), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

/* ---------- Gemini Files API: lets Gemini actually watch/listen to media ---------- */
async function geminiUploadFile(filePath, mime, name) {
  const ai = getAi();
  let f = await ai.files.upload({
    file: filePath,
    config: { mimeType: mime, displayName: String(name).slice(0, 60) }
  });
  for (let i = 0; i < 80 && f?.state === 'PROCESSING'; i++) {
    await wait(3000);
    f = await ai.files.get({ name: f.name });
  }
  if (f?.state !== 'ACTIVE') throw new Error('تعذرت معالجة الملف عند Gemini (الحالة: ' + (f?.state || 'غير معروفة') + ').');
  return { uri: f.uri, mime: f.mimeType || mime, at: Date.now() };
}

async function prepareFiles(session, jobId) {
  const out = [];
  const targets = session.assets.filter(a => a.kind === 'video' || (a.kind === 'audio' && (a.duration || 0) > 5));
  let i = 0;
  for (const a of targets) {
    setJob(jobId, { stage: 'gemini', message: `رفع «${a.original}» ليشاهده ويسمعه Gemini (${++i}/${targets.length})…` });
    if (!a.gem || Date.now() - a.gem.at > 40 * 3600e3) {
      let mime = a.mime || 'application/octet-stream';
      if (/m4a|mp4a|x-m4a/i.test(mime)) mime = 'audio/mp4';
      a.gem = await geminiUploadFile(path.join(session.dir, a.name), mime, a.original);
      saveMeta(session);
    }
    out.push({ label: `assets/${a.name} (${a.kind === 'video' ? 'فيديو' : 'صوت'} — ${a.original})`, fileUri: a.gem.uri, mime: a.gem.mime });
  }
  return out;
}

/* ---------- Pro Motion Director & Film Editor Prompt ---------- */
function buildPrompt(session, message, currentSpec, fmtKey, external = false, segment = null, sceneImages = null) {
  const hasVideo = session.assets.some(a => a.kind === 'video');
  const hasAudio = session.assets.some(a => a.kind === 'audio');
  const hasImage = session.assets.some(a => a.kind === 'image');
  const edit = hasVideo || hasAudio;

  const L = [
    `أنت مخرج موشن جرافيك ومونتير أفلام وثائقية وإعلانية عالمي. مهمتك تصميم فيديو احترافي بنسبة ${fmtKey} **من الصفر** بما يناسب الموضوع والمادة أمامك، عبر بنية طبقات (layers) مرنة تمامًا — لا تستخدم أي قوالب مكررة أو جامدة أو ملصقات عشوائية.`,
    '',
    'أعد كائن JSON واحدًا بهذا الهيكل:',
    '{',
    '  "theme": {"bg1":"#070b14","bg2":"#0f1626","accent":"#22d3ee","accent2":"#7c5cff","text":"#eef2fb"},',
    '  "grade": "cinematic|warm|cool|bw|vintage|moody|vibrant|none",',
    '  "captionStyle": "doc|viral|karaoke|bold|minimal",',
    '  "overlay": {"grain":0.04,"vignette":0.28,"progressBar":true,"letterbox":false},',
    '  "music": {"src":"assets/..","volume":0.25,"ducking":true},',
    '  "narration": {"src":"assets/..","volume":1,"from":0},',
    '  "captions": [{"from":0.0,"to":2.4,"text":"جملة قصيرة مع كلمة مميزة","highlight":"مميزة"}],',
    '  "sfx": [{"at":0.0,"kind":"whoosh","volume":0.24}],',
    '  "scenes": [',
    '    {',
    '      "duration": 3.5,',
    '      "transition": "cut|fade|slide|slideLeft|slideRight|slideUp|zoom|zoomOut|wipe|flash|blurFade",',
    '      "bg": {"type":"mesh|linear|radial|solid|none","colors":["#070b14","#0f1626","#1e1b4b"],"angle":135},',
    '      "layers": [ ... ]',
    '    }',
    '  ]',
    '}',
    '',
    'أنواع الطبقات inside "layers" (كل طبقة لها إحداثيات نسبة مئوية x, y, w, h من 0 إلى 100، وتُرتَّب من الخلف للأمام):',
    '1) {"kind":"media","src":"assets/..","x":0,"y":0,"w":100,"h":100,"fit":"cover|contain|blur-fill","pos":"center|top|50% 20%","from":0,"rate":1,"volume":1,"kenBurns":"zoomIn|zoomOut|panLeft|panRight","overlayGrad":"bottom|top|both|radial|full","motion":{"zoomFrom":1,"zoomTo":1.12},"enter":{"type":"fade|scale|zoomOut|clipReveal","duration":0.35}}',
    '   * مهم جدًا للصوت الأصلي: في الفيديو اجعل volume: 1 للحفاظ على الصوت الأصلي للمتحدث/التصفيق/الحدث، أو 0.25 تحت تعليق صوتي (narration)، ولا تضع volume: 0 إلا إذا طلب المستخدم كتم الصوت الأصلي أو استبداله بموسيقى.',
    '   * عند وضع مقطعين معًا (Split Screen مثل الريلز الوثائقية): ضع طبقة x:0,y:0,w:100,h:50 وطبقة ثانية x:0,y:50,w:100,h:50 + خط فاصل shape:line عند y:49.8!',
    '   * عند اختلاف أبعاد الفيديو/الصورة عن الإطار: استخدم fit:"blur-fill" لمنع الفراغات السوداء.',
    '2) {"kind":"shape","shape":"rect|circle|line|divider|glass|glow|grid|dots|particles|lightLeak|lowerThird","x":..,"y":..,"w":..,"h":..,"fill":"..","accent":"#22d3ee","radius":24,"title":"(لـ lowerThird)","subtitle":"(لـ lowerThird)","drawProgress":true,"enter":{"type":"slideUp","delay":0.1}}',
    '3) {"kind":"svg","x":..,"y":..,"w":..,"h":..,"viewBox":"0 0 200 200","drawDuration":0.9,"elements":[{"tag":"path","d":"M..","fill":"none","stroke":"ACCENT","strokeWidth":4,"strokeLinecap":"round","animateDraw":true}],"motion":{"floatAmp":8}}',
    '   * ارسم أيقونات ورسومات فيكتور وزخارف وخطوط حركة حقيقية من الصفر تناسب الموضوع.',
    '4) {"kind":"text","x":8,"y":18,"w":84,"text":"نص عربي قوي","highlight":"قوي","highlightColor":"#22d3ee","anim":"wordPop|wordSlide|fadeUp|typewriter|counter|static","fontSize":68,"weight":900,"color":"#eef2fb","align":"center","bg":"rgba(15,22,38,0.82)","padX":26,"padY":12,"radius":18,"stroke":{"width":2,"color":"#000000"},"enter":{"type":"slideUp","delay":0.1}}',
    '   * مهم: إذا أردت خلفية أو كبسولة خلف النص، استخدم خصائص "bg" و"padX" و"padY" و"radius" داخل طبقة text نفسها، ولا تضع طبقة shape:pill منفصلة خلف النص حتى لا يخرج النص عنها!',
    '5) {"kind":"list","x":8,"y":24,"w":84,"items":[{"icon":"01","text":"..","value":".."}],"layout":"cards|minimal","fontSize":42,"gap":18}',
    '6) {"kind":"stat","x":15,"y":24,"w":70,"variant":"ring|bigNumber","value":"94%","label":"..","sub":".."}',
    '',
    'قواعد صارمة لمنع الأخطاء البصرية:',
    '- ثيم المنصة: التزم بلوحة الألوان الداكنة الحديثة للمنصة (#070b14, #0f1626, #7c5cff, #22d3ee, #eef2fb) ما لم يطلب المستخدم ألوانًا أخرى صراحة.',
    '- ممنوع أي ستيكر أو شارة ركنية: لا تضع أي overlay.badge أو أي كلمة تزيينية عائمة في الزاوية.',
    '- منع تداخل النصوص مع الترجمة السفلية (Safe Caption Zone): إذا كانت هناك ترجمة captions في الأسفل، فاجعل جميع طبقات text وstat وlist في النصف العلوي أو الأوسط (y <= 55) واترك المنطقة السفلية (y من 66 إلى 100) فارغة تمامًا للترجمة.',
    '- ممنوع تكرار الترجمة: تفحّص الفيديو المرفوع جيدًا؛ إذا كان يحتوي أصلًا على ترجمة مكتوبة مدمجة داخل الفيديو، اترك مصفوفة "captions": [] فارغة تمامًا حتى لا تتراكب ترجمتان فوق بعضهما!',
    '- الانتقالات: استخدم "cut" في المونتاج السريع (70% من القطعات) و"zoom"/"slideLeft"/"flash"/"blurFade" في نقاط التحول فقط.',
    '- المؤثرات الصوتية sfx: المتاح (whoosh, swoosh, boom, hit, riser, pop, chime, shutter). استخدمها بحذر وندرة شديدة عند الافتتاحية أو إبراز رقم/لقطة مفصلية فقط وبصوت خافت (volume: 0.18–0.28). لا تضع SFX عند كل مشهد!'
  ];

  if (session.assets.length) {
    L.push('', 'الملفات المرفوعة المتاحة (استخدم المسارات بالضبط):');
    for (const a of session.assets) {
      L.push(`- assets/${a.name} | ${{ image: 'صورة', video: 'فيديو', audio: 'صوت' }[a.kind]} | الاسم الأصلي: ${a.original}${a.duration ? ` | المدة: ${a.duration.toFixed(1)} ث` : ''}`);
    }
    L.push('الصوت يوضع في music أو narration فقط.' + (external ? '' : ' الفيديوهات والتسجيلات الصوتية مرفقة مع هذه الرسالة لتشاهدها وتسمعها بالكامل فعليًا.'));
  }

  if (segment && Number.isFinite(Number(segment.startSec)) && Number.isFinite(Number(segment.endSec))) {
    const startSec = r1(Math.max(0, Number(segment.startSec)));
    const endSec = r1(Math.max(startSec + 1, Number(segment.endSec)));
    const segDur = r1(endSec - startSec);
    const idx = (Number(segment.index) || 0) + 1;
    const totalSegs = Number(segment.totalSegments) || 1;
    L.push(
      '',
      `تقسيم العمل (الجزء ${idx} من ${totalSegs} — النافذة الزمنية: من ${startSec} ث إلى ${endSec} ث، المدة المستهدفة ≈ ${segDur} ثوانٍ):`,
      `- ركّز في هذا الرد على إنتاج/مونتاج هذه الشريحة الزمنية فقط (${startSec}s ← ${endSec}s) من الفيديو أو الصوت الأصلي.`,
      `- اجعل مجموع مدد scenes في هذا الجزء قريبًا جدًا من ${segDur} ثوانٍ.`,
      `- في طبقات media من الفيديو الأصلي، اجعل قيمة "from" بين ${startSec} و${Math.max(startSec, r1(endSec - 0.8))} ثانية ولا تخرج خارج هذا النطاق الزمني.`,
      `- اجعل أوقات "captions" (إن لم توجد ترجمة مدمجة) و"sfx" نسبية لبداية هذا الجزء (من 0.0 إلى ${segDur}).`
    );
  }

  if (sceneImages && typeof sceneImages === 'object' && Object.keys(sceneImages).length) {
    const lines = Object.entries(sceneImages)
      .filter(([, src]) => src)
      .map(([k, src]) => `- المشهد رقم ${Number(k) + 1}: ادمج الصورة ${src} بشكل بارز وإبداعي داخل طبقات هذا المشهد.`);
    if (lines.length) L.push('', 'صور مخصصة لكل مشهد حددها المستخدم:', ...lines);
  }

  if (edit) {
    L.push(
      '',
      'وضع المونتاج الوثائقي والسينمائي المتقدم (مفعّل):',
      '- شاهد الفيديو واستمع للصوت الأصلي بالكامل بدقة. احذف الصمت والحشو واللقطات المهزوزة.',
      '- ابدأ بـ Hook بصري قوي في أول 2–3.5 ثوانٍ، وحافظ على الصوت الأصلي للمتحدث/الحدث (volume: 1) ووازنه مع الموسيقى (ducking: true).',
      '- قطّع بإيقاع حيوي (1.8–4.5 ثوانٍ للقطات السريعة، وأطول قليلاً للجمل المؤثرة)، ونوّع بين لقطة عامة وتقريب ديناميكي (motion: {zoomFrom: 1, zoomTo: 1.12}) واستخدم lowerThird في النصف العلوي عند التعريف.',
      '- أضف captions متزامنة (فقط إذا خلا الفيديو الأصلي من ترجمة مدمجة)، مع تفعيل overlay: {"grain": 0.04, "vignette": 0.28, "progressBar": true}.'
    );
  } else {
    L.push(
      '',
      'وضع الموشن جرافيك من الصفر:',
      '- اصنع 4–7 مشاهد مترابطة بإيقاع متصاعد، بحيث يختلف كل مشهد في تكوينه المكاني (x,y,w,h) عن سابقه.',
      hasImage ? '- ادمج الصور المرفوعة بإبداع (كروت زجاجية، تقسيم قطري/نصفي، خلفية blur-fill، حركة Ken Burns، مع نصوص SVG).' : '- ارسم عناصر SVG أصلية مخصصة للموضوع في كل مشهد، واستخدم النصوص الحركية (wordPop / wordSlide / counter) والجزيئات والإضاءات (glow / lightLeak) بألوان المنصة.'
    );
  }

  if (currentSpec) {
    L.push('', 'المشاهد الحالية لهذا الجزء (عدّلها بدقة حسب طلب المستخدم مع الحفاظ على باقي الجودة، وأعد JSON الكامل):', JSON.stringify(currentSpec), 'طلب التعديل: ' + message);
  } else {
    L.push('', 'طلب المستخدم: ' + message);
  }
  L.push(external ? 'أعد الـ JSON فقط داخل كتلة واحدة ```json بلا أي شرح.' : 'أعد JSON فقط بلا Markdown أو شرح.');
  return L.join('\n');
}

async function generateSpec(prompt, jobId, session, fmtKey, images = [], big = false, sceneImages = null) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt++) {
    setJob(jobId, {
      stage: attempt === 1 ? 'gemini' : 'gemini_retry',
      attempt,
      message: attempt === 1 ? 'جارٍ إخراج المشاهد من الصفر…' : `إعادة المحاولة ${attempt}/${MAX_GEMINI_ATTEMPTS}…`,
      terminal: false
    });
    const t0 = Date.now();
    try {
      const text = await callGemini(activeModel, prompt, big ? 300_000 : GEMINI_TIMEOUT_MS, images, true);
      if (!text) throw new Error('Gemini returned an empty response.');
      const spec = sanitizeSpec(text, session, fmtKey, sceneImages);
      console.log(`[Gemini] model=${activeModel} job=${jobId} attempt=${attempt} ms=${Date.now() - t0} ok scenes=${spec.scenes.length}`);
      return spec;
    } catch (e) {
      lastError = e;
      console.error(`[Gemini] model=${activeModel} job=${jobId} attempt=${attempt} ms=${Date.now() - t0} status=${e.status || 'net'} ${String(e.message).slice(0, 220)}`);
      if (isQuotaError(e)) break;
      const bad = (e.status === 404 || e.status === 400) && /model|not found|not supported/i.test(String(e.message));
      const busy = [503, 504].includes(e.status) || /high demand|overload/i.test(String(e.message));
      if (bad || busy) {
        const next = MODEL_FALLBACKS[(MODEL_FALLBACKS.indexOf(activeModel) + 1) % MODEL_FALLBACKS.length];
        if (next !== activeModel) {
          activeModel = next;
          if (bad) { attempt--; continue; }
        }
      }
      if (!isRetryable(e) || attempt === MAX_GEMINI_ATTEMPTS) break;
      const d = retryDelayMs(e, attempt);
      setJob(jobId, { stage: 'gemini_retry', message: `Gemini مشغول. إعادة المحاولة ${attempt + 1}/${MAX_GEMINI_ATTEMPTS} بعد ${Math.ceil(d / 1000)} ثوانٍ…` });
      await wait(d);
    }
  }
  const err = new Error(safeUserError(lastError));
  err.quotaExhausted = isQuotaError(lastError);
  throw err;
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

async function runScene(jobId, session, message, spec, fmtKey, segment = null, sceneImages = null) {
  try {
    let files = [];
    try { files = await prepareFiles(session, jobId); }
    catch (e) {
      const err = new Error('تعذر رفع الملفات إلى Gemini للتحليل: ' + safeUserError(e));
      err.quotaExhausted = isQuotaError(e);
      throw err;
    }
    const thumbs = sessionImages(session).filter(im => !files.some(f => f.label.startsWith(im.label.split(' ')[0])));
    const out = await generateSpec(
      buildPrompt(session, message, spec, fmtKey, false, segment, sceneImages),
      jobId,
      session,
      fmtKey,
      [...files, ...thumbs],
      files.length > 0,
      sceneImages
    );
    const segNote = segment ? ` (الجزء ${(Number(segment.index) || 0) + 1}/${segment.totalSegments || 1})` : '';
    setJob(jobId, {
      stage: 'scene_ready',
      message: (spec ? `تم تعديل المشاهد${segNote}.` : files.length ? `تم المونتاج${segNote}: ${out.scenes.length} مشهد احترافي.` : `تم تصميم ${out.scenes.length} مشاهد مخصصة${segNote}.`),
      spec: out,
      terminal: true
    });
  } catch (e) {
    setJob(jobId, {
      stage: 'failed',
      message: e.message,
      error: e.message,
      quotaExhausted: !!e.quotaExhausted || isQuotaError(e),
      terminal: true
    });
  }
}

async function runRender(jobId, session, spec, fmtKey) {
  try {
    const names = collectSpecAssets(spec);
    setJob(jobId, { stage: 'upload', message: 'رفع بيانات الفيديو إلى GitHub…' });
    await uploadFile(`scenes/${jobId}/props.json`, Buffer.from(JSON.stringify({ spec }), 'utf8'), jobId);
    let i = 0;
    for (const name of names) {
      const a = session.assets.find(x => x.name === name);
      setJob(jobId, { stage: 'upload', message: `رفع الملفات ${++i}/${names.size}: ${a?.original || name}` });
      await uploadFile(`scenes/${jobId}/assets/${name}`, await fs.promises.readFile(path.join(session.dir, name)), jobId);
    }
    for (const k of new Set((spec.sfx || []).map(x => x.kind))) {
      await uploadFile(`scenes/${jobId}/assets/sfx-${k}.wav`, sfxBuf(k), jobId);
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
    if (s.assets.length >= 16) throw Object.assign(new Error('الحد الأقصى 16 ملفًا في الجلسة.'), { code: 400 });
    const original = String(req.query.name || 'file').slice(0, 80);
    const MIME_EXT = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'audio/ogg': '.ogg' };
    let ext = path.extname(original).toLowerCase().replace(/[^.a-z0-9]/g, '');
    if (!/^\.[a-z0-9]{2,6}$/.test(ext)) ext = MIME_EXT[mime.split(';')[0].trim().toLowerCase()] || (kind === 'video' ? '.mp4' : kind === 'image' ? '.jpg' : '.mp3');
    const name = `${kind}-${Date.now().toString(36)}${Math.floor(Math.random() * 99)}${ext}`;
    fs.mkdirSync(s.dir, { recursive: true });
    await fs.promises.writeFile(path.join(s.dir, name), req.body);
    const duration = Number(req.query.duration) > 0 ? Number(req.query.duration) : null;
    const asset = { name, kind, original, size: req.body.length, duration, mime };
    s.assets.push(asset); saveMeta(s);
    res.json({ success: true, asset: pub(asset) });
  } catch (e) { fail(res, e.type === 'entity.too.large' ? Object.assign(e, { code: 413, message: 'الملف أكبر من 100 ميغابايت.' }) : e); }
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
    a.thumbs = (Array.isArray(req.body?.frames) ? req.body.frames : []).slice(0, 8).filter(f => typeof f === 'string' && f.startsWith(pre) && f.length < 260000).map(f => f.slice(pre.length));
    saveMeta(s); res.json({ success: true, count: a.thumbs.length });
  } catch (e) { fail(res, e); }
});

const fmtOf = v => (FORMATS[v] ? v : '9:16');
const specOf = (s, v, fk) => { try { return v ? sanitizeSpec(v, s, fk) : null; } catch { return null; } };

app.post('/api/prompt', (req, res) => {
  try {
    const s = getSession(cleanSid(req.body?.sessionId)); const fk = fmtOf(req.body?.format);
    const message = String(req.body?.message || '').trim();
    if (message.length < 2) throw Object.assign(new Error('اكتب رسالة أوضح.'), { code: 400 });
    const seg = req.body?.segment && typeof req.body.segment === 'object' ? req.body.segment : null;
    const scImgs = req.body?.sceneImages && typeof req.body.sceneImages === 'object' ? req.body.sceneImages : null;
    res.json({ success: true, prompt: buildPrompt(s, message, specOf(s, req.body?.spec, fk), fk, true, seg, scImgs) });
  } catch (e) { fail(res, e); }
});

app.post('/api/import', (req, res) => {
  try {
    const s = getSession(cleanSid(req.body?.sessionId));
    const scImgs = req.body?.sceneImages && typeof req.body.sceneImages === 'object' ? req.body.sceneImages : null;
    res.json({ success: true, spec: sanitizeSpec(String(req.body?.text || ''), s, fmtOf(req.body?.format), scImgs) });
  } catch (e) { fail(res, e); }
});

app.post('/api/chat', (req, res) => {
  try {
    needEnv('GEMINI_API_KEY');
    const s = getSession(cleanSid(req.body?.sessionId)); const fk = fmtOf(req.body?.format);
    const message = String(req.body?.message || '').trim();
    if (message.length < 2) throw Object.assign(new Error('اكتب رسالة أوضح.'), { code: 400 });
    if (message.length > 2000) throw Object.assign(new Error('الرسالة طويلة (الحد 2000 حرف).'), { code: 400 });
    const seg = req.body?.segment && typeof req.body.segment === 'object' ? req.body.segment : null;
    const scImgs = req.body?.sceneImages && typeof req.body.sceneImages === 'object' ? req.body.sceneImages : null;
    const jobId = newId();
    setJob(jobId, { type: 'scene', stage: 'gemini', message: 'جارٍ إخراج المشاهد بدقة…', terminal: false });
    res.status(202).json({ success: true, jobId });
    runScene(jobId, s, message, specOf(s, req.body?.spec, fk), fk, seg, scImgs);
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

app.get('/api/sfx/:kind.wav', (req, res) => {
  if (!SFX.includes(req.params.kind)) return res.status(404).end();
  res.type('audio/wav').send(sfxBuf(req.params.kind));
});

app.post('/api/studio', async (req, res) => {
  try {
    const s = getSession(cleanSid(req.body?.sessionId)); const spec = sanitizeSpec(req.body?.spec, s, fmtOf(req.body?.format));
    const rd = f => fs.readFileSync(path.join(__dirname, f));
    const files = [
      { name: 'remotion/package.json', data: rd('remotion/package.json') },
      { name: 'remotion/src/index.js', data: rd('remotion/src/index.js') },
      { name: 'shared/scenes.js', data: rd('shared/scenes.js') },
      { name: 'remotion/props.json', data: Buffer.from(JSON.stringify({ spec }, null, 2)) },
      { name: 'README.txt', data: Buffer.from('1) cd remotion\n2) npm install\n3) npm run studio   (واجهة Remotion Studio مع مشروعك)\n4) npm run render    (تصدير out.mp4)\n') }
    ];
    const names = collectSpecAssets(spec);
    let size = 0;
    for (const n of names) {
      const d = await fs.promises.readFile(path.join(s.dir, n));
      size += d.length;
      if (size > 250 * 1024 * 1024) throw Object.assign(new Error('الملفات أكبر من أن تُصدَّر دفعة واحدة.'), { code: 413 });
      files.push({ name: `remotion/public/assets/${n}`, data: d });
    }
    for (const k of new Set((spec.sfx || []).map(x => x.kind))) files.push({ name: `remotion/public/assets/sfx-${k}.wav`, data: sfxBuf(k) });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="remotion-studio-project.zip"' }).end(makeZip(files));
  } catch (e) { fail(res, e); }
});

app.get('/scenes.js', (_q, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'shared', 'scenes.js')));
app.get('/firebase-config.json', (_q, res) => res.sendFile(path.join(__dirname, 'firebase-applet-config.json')));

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
      res.set({ 'Content-Type': 'video/mp4', 'Content-Disposition': `attachment; filename="video-${job.jobId}.mp4"`, 'Content-Length': f.data.length });
      return res.end(f.data);
    } catch {
      res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="video-${job.jobId}.zip"` });
      return res.end(zip);
    }
  } catch (e) { res.status(502).send('تعذر تنزيل الفيديو: ' + e.message); }
});

app.get('/health', (_q, res) => res.json({ ok: true, model: activeModel }));
app.get('/api/diagnose', async (_q, res) => {
  const out = { env: { GEMINI_API_KEY: !!process.env.GEMINI_API_KEY, GITHUB_TOKEN: !!process.env.GITHUB_TOKEN, GITHUB_OWNER: OWNER || null, GITHUB_REPO: REPO || null, GITHUB_BRANCH: BRANCH, model: activeModel }, gemini: null, github: null, workflow: null };
  const t0 = Date.now();
  try {
    const text = await callGemini(activeModel, '{"ok":true}', 25_000, [], false);
    out.gemini = { ok: true, ms: Date.now() - t0, text: String(text).slice(0, 60) };
  } catch (e) {
    out.gemini = { ok: false, ms: Date.now() - t0, status: e.status || null, error: String(e.message).slice(0, 300) };
  }
  try {
    const r = await githubJson(apiBase()); out.github = { ok: true, repo: r.full_name, canPush: r.permissions?.push ?? 'unknown' };
    out.workflow = { ok: true, state: (await githubJson(`${apiBase()}/actions/workflows/render.yml`)).state };
  } catch (e) { out[out.github ? 'workflow' : 'github'] = { ok: false, status: e.status || null, error: String(e.message).slice(0, 300) }; }
  res.json(out);
});

app.listen(PORT, '0.0.0.0', () => console.log(`AI Video Factory listening on port ${PORT}`));
