// Bespoke Motion-Graphics & Documentary Compositor (browser preview + Remotion single source of truth).
// Supports custom multi-layer scenes built from scratch + legacy template fallback.

export function specMeta(spec) {
  const fps = spec.fps || 30;
  const [width, height] = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] }[spec.format] || [1080, 1920];
  const durationInFrames = Math.max(1, (spec.scenes || []).reduce((a, s) => a + Math.round((s.duration || 4) * fps), 0));
  return { fps, width, height, durationInFrames };
}

export function computeMusicVolume(spec, frame, fps, totalFrames) {
  const mus = spec?.music;
  if (!mus) return 0;
  const base = Math.min(1, Math.max(0, mus.volume ?? 0.25));
  const t = frame / fps;
  const totalSec = totalFrames / fps;
  const fadeIn = mus.fadeIn ?? 0.6;
  const fadeOut = mus.fadeOut ?? 1.0;
  let gain = 1;
  if (fadeIn > 0 && t < fadeIn) gain *= Math.min(1, Math.max(0, t / fadeIn));
  if (fadeOut > 0 && t > totalSec - fadeOut) gain *= Math.min(1, Math.max(0, (totalSec - t) / fadeOut));

  if (mus.ducking !== false) {
    let speaking = false;
    if (spec.narration && (spec.narration.volume ?? 1) > 0.2) {
      speaking = true;
    } else {
      let cur = 0;
      for (const sc of spec.scenes || []) {
        const dur = sc.duration || 4;
        if (t >= cur && t < cur + dur) {
          if (Array.isArray(sc.layers)) {
            if (sc.layers.some(l => l.kind === 'media' && l.mediaKind === 'video' && (l.volume ?? 1) >= 0.35)) speaking = true;
          } else if (['clip', 'media', 'split'].includes(sc.type) && sc.media?.kind === 'video' && (sc.volume ?? 1) >= 0.35) {
            speaking = true;
          }
          break;
        }
        cur += dur;
      }
    }
    if (speaking) gain *= 0.38;
  }
  return base * gain;
}

export function makeVideo(React, env) {
  const h = React.createElement;
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = t => 1 - Math.pow(1 - clamp(t), 3);
  const easeInOut = t => { const c = clamp(t); return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2; };
  const pr = (f, start, len) => easeOut((f - start) / Math.max(1, len));
  const hash = n => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

  const FONT = '"Noto Kufi Arabic","Noto Sans Arabic","Cairo","Segoe UI",Tahoma,Arial,sans-serif';
  const fill = { position: 'absolute', left: 0, top: 0, width: '100%', height: '100%' };
  const center = { ...fill, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' };
  const cover = { position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', objectFit: 'cover' };

  const GR = {
    none: 'none',
    cinematic: 'contrast(1.12) saturate(1.1) brightness(.96)',
    warm: 'sepia(.16) saturate(1.18) contrast(1.06)',
    cool: 'hue-rotate(-8deg) saturate(1.06) contrast(1.08)',
    bw: 'grayscale(1) contrast(1.2)',
    vintage: 'sepia(.28) contrast(1.08) brightness(.94) saturate(.88)',
    moody: 'contrast(1.18) saturate(.85) brightness(.9)',
    vibrant: 'saturate(1.28) contrast(1.08)'
  };

  const mediaEl = (m, style, vol, trim) => {
    if (!m) return null;
    const isVid = m.kind === 'video';
    return h(isVid ? env.Video : env.Img, {
      src: m.src,
      style,
      volume: vol !== undefined ? vol : 1,
      from: trim?.from || 0,
      rate: trim?.rate || 1
    });
  };

  /* ---------- Ambient / Custom Background ---------- */
  function SceneBg({ bg, T, f, W, H }) {
    if (bg?.type === 'none') return null;
    const c1 = bg?.colors?.[0] || T.bg1;
    const c2 = bg?.colors?.[1] || T.bg2;
    const c3 = bg?.colors?.[2] || T.accent;
    const angle = (bg?.angle ?? 135) + (bg?.animated !== false ? Math.sin(f / 90) * 18 : 0);

    if (bg?.type === 'solid') {
      return h('div', { style: { ...fill, background: c1 } });
    }
    if (bg?.type === 'radial') {
      return h('div', { style: { ...fill, background: `radial-gradient(circle at 50% 42%, ${c2} 0%, ${c1} 75%)` } });
    }
    const blob = (i, c, sz, op) => h('div', {
      key: i,
      style: {
        position: 'absolute', width: sz, height: sz, opacity: op, pointerEvents: 'none',
        background: `radial-gradient(circle, ${c} 0%, transparent 68%)`,
        left: W * (0.18 + 0.64 * (0.5 + 0.5 * Math.sin(f / 72 + i * 2.1))) - sz / 2,
        top: H * (0.15 + 0.7 * (0.5 + 0.5 * Math.cos(f / 88 + i * 1.7))) - sz / 2
      }
    });
    return h('div', { style: { ...fill, background: `linear-gradient(${angle}deg, ${c1}, ${c2})` } },
      bg?.type !== 'linear' && blob(0, c3, W * 0.9, 0.28),
      bg?.type !== 'linear' && blob(1, c2, W * 1.1, 0.45),
      h('div', { style: { ...fill, background: 'radial-gradient(ellipse at center, transparent 52%, rgba(0,0,0,.42))' } })
    );
  }

  /* ---------- Layer Transform (Enter, Exit, Continuous Motion) ---------- */
  function computeLayerAnim(l, f, d, fps, u) {
    const enter = l.enter || {};
    const exit = l.exit || {};
    const delayF = Math.round((enter.delay || 0) * fps);
    const durF = Math.max(1, Math.round((enter.duration ?? 0.45) * fps));
    const pe = pr(f, delayF, durF);

    let op = l.opacity ?? 1;
    let tx = 0, ty = 0, sc = 1, rot = l.rotate || 0, blurPx = l.blur || 0, clipPath;

    switch (enter.type) {
      case 'fade': op *= pe; break;
      case 'slideUp': op *= clamp(pe * 1.6); ty += (1 - pe) * 70 * u; break;
      case 'slideDown': op *= clamp(pe * 1.6); ty -= (1 - pe) * 70 * u; break;
      case 'slideLeft': op *= clamp(pe * 1.6); tx += (1 - pe) * 90 * u; break;
      case 'slideRight': op *= clamp(pe * 1.6); tx -= (1 - pe) * 90 * u; break;
      case 'scale': op *= clamp(pe * 1.5); sc *= lerp(0.82, 1, pe); break;
      case 'zoomOut': op *= clamp(pe * 1.5); sc *= lerp(1.18, 1, pe); break;
      case 'blurIn': op *= pe; blurPx += (1 - pe) * 14; break;
      case 'clipReveal': clipPath = `inset(0 0 ${(1 - pe) * 100}% 0)`; break;
      default: break;
    }

    if (exit.type && exit.type !== 'none') {
      const exDur = Math.max(1, Math.round((exit.duration ?? 0.3) * fps));
      const exP = clamp((d - f) / exDur);
      if (exit.type === 'fade') op *= exP;
      else if (exit.type === 'slideUp') { op *= exP; ty -= (1 - exP) * 50 * u; }
      else if (exit.type === 'slideDown') { op *= exP; ty += (1 - exP) * 50 * u; }
      else if (exit.type === 'scale') { op *= exP; sc *= lerp(0.88, 1, exP); }
    }

    const life = clamp(f / Math.max(1, d));
    const m = l.motion || {};
    if (m.zoomFrom !== undefined || m.zoomTo !== undefined) sc *= lerp(m.zoomFrom ?? 1, m.zoomTo ?? 1, easeInOut(life));
    if (m.panXFrom !== undefined || m.panXTo !== undefined) tx += lerp(m.panXFrom ?? 0, m.panXTo ?? 0, easeInOut(life)) * u;
    if (m.panYFrom !== undefined || m.panYTo !== undefined) ty += lerp(m.panYFrom ?? 0, m.panYTo ?? 0, easeInOut(life)) * u;
    if (m.rotateFrom !== undefined || m.rotateTo !== undefined) rot += lerp(m.rotateFrom ?? 0, m.rotateTo ?? 0, easeInOut(life));
    if (m.floatAmp) ty += Math.sin((f / fps) * (m.floatSpeed || 2.2) * Math.PI) * m.floatAmp * u;

    return { op, tx, ty, sc, rot, blurPx, clipPath, pe };
  }

  function kenBurnsTransform(kb, life) {
    if (!kb) return '';
    const t = easeInOut(life);
    switch (kb) {
      case 'zoomIn': return `scale(${lerp(1, 1.14, t)})`;
      case 'zoomOut': return `scale(${lerp(1.14, 1, t)})`;
      case 'panLeft': return `scale(1.12) translateX(${lerp(3, -3, t)}%)`;
      case 'panRight': return `scale(1.12) translateX(${lerp(-3, 3, t)}%)`;
      case 'panUp': return `scale(1.12) translateY(${lerp(3, -3, t)}%)`;
      case 'panDown': return `scale(1.12) translateY(${lerp(-3, 3, t)}%)`;
      default: return '';
    }
  }

  /* ---------- Kinetic & Highlighted Text Renderer ---------- */
  function renderStyledText(txt, highlight, highlightColor, T) {
    const str = String(txt || '');
    if (!highlight || !str.includes(highlight)) return str;
    const idx = str.indexOf(highlight);
    const before = str.slice(0, idx);
    const after = str.slice(idx + highlight.length);
    return [
      before,
      h('span', { key: 'hl', style: { color: highlightColor || T.accent, fontWeight: 900 } }, highlight),
      after
    ];
  }

  function LayerText({ l, T, u, f, fps, pe }) {
    const txt = String(l.text || '');
    const fs = (l.fontSize || 58) * u;
    const color = l.color || T.text;
    const anim = l.anim || 'fadeUp';
    const baseStyle = {
      fontSize: fs,
      fontWeight: l.weight || 800,
      lineHeight: l.lineHeight || 1.38,
      letterSpacing: l.letterSpacing ? `${l.letterSpacing * u}px` : undefined,
      textAlign: l.align || 'center',
      direction: l.dir || 'rtl',
      color: l.gradient ? 'transparent' : color,
      backgroundImage: l.gradient ? `linear-gradient(135deg, ${l.gradient[0]}, ${l.gradient[1] || T.accent})` : undefined,
      WebkitBackgroundClip: l.gradient ? 'text' : undefined,
      backgroundClip: l.gradient ? 'text' : undefined,
      WebkitTextStroke: l.stroke ? `${(l.stroke.width || 2) * u}px ${l.stroke.color || '#000'}` : undefined,
      textShadow: l.textShadow || '0 4px 20px rgba(0,0,0,.55)',
      padding: l.bg ? `${(l.padY ?? 14) * u}px ${(l.padX ?? 26) * u}px` : undefined,
      background: l.bg || undefined,
      borderRadius: l.bg ? (l.radius ?? 18) * u : undefined,
      border: l.bg && l.border ? `${(l.border.width || 2) * u}px solid ${l.border.color}` : undefined,
      width: '100%'
    };

    const delayF = Math.round((l.enter?.delay || 0) * fps);

    if (anim === 'wordPop' || anim === 'wordSlide') {
      const words = txt.split(/\s+/).filter(Boolean);
      const stag = l.stagger || 3;
      const hlWords = l.highlight ? String(l.highlight).split(/\s+/).filter(Boolean) : [];
      return h('div', {
        style: {
          ...baseStyle,
          display: 'flex', flexWrap: 'wrap',
          justifyContent: l.align === 'right' ? 'flex-start' : l.align === 'left' ? 'flex-end' : 'center',
          gap: `${6 * u}px ${16 * u}px`
        }
      }, words.map((w, i) => {
        const wp = pr(f, delayF + i * stag, 10);
        const isHl = hlWords.some(hw => w.includes(hw));
        const tx = anim === 'wordSlide' ? (1 - wp) * 28 * u : 0;
        const ty = anim === 'wordPop' ? (1 - wp) * 34 * u : 0;
        return h('span', {
          key: i,
          style: {
            display: 'inline-block',
            opacity: wp,
            color: isHl ? (l.highlightColor || T.accent) : (l.gradient ? undefined : color),
            transform: `translate(${tx}px, ${ty}px) scale(${lerp(0.84, 1, wp)})`
          }
        }, w);
      }));
    }

    if (anim === 'typewriter') {
      const chars = [...txt];
      const count = Math.floor(clamp((f - delayF) / Math.max(8, chars.length * 1.1)) * chars.length);
      return h('div', { style: baseStyle }, chars.slice(0, count).join(''));
    }

    const rtlVal = /[\u0600-\u06FF]/.test(txt) ? 'rtl' : 'ltr';
    if (anim === 'counter') {
      const m = txt.match(/^(\D*?)([\d.,]+)(.*)$/);
      const p = pr(f, delayF, 34);
      if (m) {
        const n = parseFloat(m[2].replace(/,/g, ''));
        const shown = Number.isInteger(n) ? Math.round(n * p).toLocaleString('en-US') : (n * p).toFixed(1);
        return h('div', { style: { ...baseStyle, direction: rtlVal } }, `${m[1]}${shown}${m[3]}`);
      }
    }

    return h('div', { style: baseStyle }, renderStyledText(txt, l.highlight, l.highlightColor, T));
  }

  /* ---------- Custom SVG Vector Layer ---------- */
  const SVG_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'g']);
  function LayerSvg({ l, T, f, fps }) {
    const delayF = Math.round((l.enter?.delay || 0) * fps);
    const drawDur = Math.max(10, Math.round((l.drawDuration ?? 0.9) * fps));
    const drawP = pr(f, delayF, drawDur);

    const renderNode = (el, idx) => {
      if (!el || !SVG_TAGS.has(el.tag)) return null;
      const props = { key: idx };
      const allowed = ['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2', 'points',
        'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeDasharray', 'opacity', 'transform'];
      for (const k of allowed) {
        if (el[k] !== undefined) {
          props[k] = el[k] === 'ACCENT' ? T.accent : el[k] === 'TEXT' ? T.text : el[k];
        }
      }
      if (el.animateDraw) {
        props.pathLength = 1;
        props.strokeDasharray = 1;
        props.strokeDashoffset = 1 - drawP;
      }
      const kids = Array.isArray(el.children) ? el.children.map(renderNode) : undefined;
      return h(el.tag, props, kids);
    };

    return h('svg', {
      viewBox: l.viewBox || '0 0 200 200',
      preserveAspectRatio: l.preserveAspectRatio || 'xMidYMid meet',
      style: { width: '100%', height: '100%', overflow: 'visible' }
    }, (l.elements || []).map(renderNode));
  }

  /* ---------- Custom Shape / VFX / LowerThird / Particles ---------- */
  function LayerShape({ l, T, u, f, W, H, pe }) {
    const shape = l.shape || 'rect';
    const accent = l.accent || T.accent;
    const fillCol = l.fill || 'rgba(255,255,255,.1)';

    if (shape === 'glass') {
      return h('div', {
        style: {
          ...fill,
          background: l.fill || 'rgba(255,255,255,.08)',
          backdropFilter: 'blur(16px)',
          WebkitBackdropFilter: 'blur(16px)',
          border: `${(l.border?.width || 2) * u}px solid ${l.border?.color || 'rgba(255,255,255,.18)'}`,
          borderRadius: (l.radius ?? 28) * u,
          boxShadow: '0 24px 60px rgba(0,0,0,.35)'
        }
      });
    }
    if (shape === 'line' || shape === 'divider') {
      const wPct = l.drawProgress !== false ? pe * 100 : 100;
      return h('div', {
        style: {
          width: `${wPct}%`, height: '100%',
          background: l.fill || accent,
          borderRadius: 999,
          marginInline: l.align === 'center' ? 'auto' : undefined
        }
      });
    }
    if (shape === 'glow') {
      return h('div', {
        style: {
          ...fill,
          background: `radial-gradient(circle, ${l.fill || accent} 0%, transparent 70%)`,
          opacity: l.opacity ?? 0.45
        }
      });
    }
    if (shape === 'grid' || shape === 'dots') {
      const gap = Math.round(48 * u);
      const bg = shape === 'dots'
        ? `radial-gradient(${l.fill || 'rgba(255,255,255,.18)'} ${2.2 * u}px, transparent ${2.2 * u}px)`
        : `linear-gradient(${l.fill || 'rgba(255,255,255,.07)'} 1px, transparent 1px), linear-gradient(90deg, ${l.fill || 'rgba(255,255,255,.07)'} 1px, transparent 1px)`;
      return h('div', { style: { ...fill, backgroundImage: bg, backgroundSize: `${gap}px ${gap}px` } });
    }
    if (shape === 'particles') {
      const count = Math.min(28, l.count || 16);
      return h('div', { style: { ...fill, pointerEvents: 'none', overflow: 'hidden' } },
        Array.from({ length: count }, (_, i) => {
          const sx = hash(i + 1) * 100;
          const sy = ((hash(i + 31) * 100 - f * (0.12 + hash(i + 71) * 0.28)) % 110 + 110) % 110 - 5;
          const sz = (5 + hash(i + 53) * 14) * u;
          const op = (0.18 + 0.42 * Math.sin(f / 18 + i)) * pe;
          return h('div', {
            key: i,
            style: {
              position: 'absolute', left: `${sx}%`, top: `${sy}%`,
              width: sz, height: sz, borderRadius: '50%',
              background: l.fill || accent, opacity: clamp(op, 0, 0.7),
              boxShadow: `0 0 ${sz * 1.8}px ${l.fill || accent}`
            }
          });
        })
      );
    }
    if (shape === 'lightLeak') {
      const shift = Math.sin(f / 32) * 20;
      return h('div', {
        style: {
          ...fill, pointerEvents: 'none', mixBlendMode: 'screen',
          background: `radial-gradient(ellipse at ${75 + shift}% 20%, ${l.fill || accent}55 0%, transparent 58%), radial-gradient(ellipse at ${20 - shift}% 85%, ${T.bg2}66 0%, transparent 55%)`
        }
      });
    }
    if (shape === 'lowerThird') {
      const barP = pr(f, 0, 14);
      const txtP = pr(f, 8, 16);
      return h('div', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 18 * u,
          background: l.fill || 'rgba(10,14,24,.82)',
          border: `1.5px solid rgba(255,255,255,.14)`,
          borderRadius: (l.radius ?? 18) * u,
          padding: `${16 * u}px ${26 * u}px`,
          boxShadow: '0 16px 40px rgba(0,0,0,.45)',
          direction: 'rtl'
        }
      },
        h('div', { style: { width: 8 * u, height: 64 * u * barP, background: accent, borderRadius: 6 * u, flex: 'none' } }),
        h('div', { style: { opacity: txtP, transform: `translateX(${(1 - txtP) * 24 * u}px)` } },
          l.title && h('div', { style: { fontSize: 38 * u, fontWeight: 900, color: '#fff', lineHeight: 1.25 } }, l.title),
          l.subtitle && h('div', { style: { fontSize: 27 * u, fontWeight: 600, color: accent, marginTop: 4 * u } }, l.subtitle)
        )
      );
    }
    if (shape === 'circle') {
      return h('div', {
        style: {
          ...fill, background: fillCol, borderRadius: '50%',
          border: l.border ? `${(l.border.width || 2) * u}px solid ${l.border.color}` : undefined
        }
      });
    }
    return h('div', {
      style: {
        ...fill, background: fillCol,
        borderRadius: shape === 'pill' ? 999 : (l.radius ?? 20) * u,
        border: l.border ? `${(l.border.width || 2) * u}px solid ${l.border.color}` : undefined
      }
    });
  }

  /* ---------- List / Stat Layers ---------- */
  function LayerList({ l, T, u, f, fps }) {
    const items = l.items || [];
    const delayF = Math.round((l.enter?.delay || 0) * fps);
    const stag = l.stagger || 9;
    const layout = l.layout || 'cards';

    return h('div', {
      style: {
        display: 'flex', flexDirection: 'column', gap: (l.gap ?? 22) * u, width: '100%', direction: 'rtl'
      }
    }, items.map((it, i) => {
      const p = pr(f, delayF + i * stag, 14);
      const itemObj = typeof it === 'string' ? { text: it } : it;
      return h('div', {
        key: i,
        style: {
          display: 'flex', alignItems: 'center', gap: 24 * u,
          background: layout === 'minimal' ? 'transparent' : (l.cardBg || 'rgba(255,255,255,.09)'),
          border: layout === 'minimal' ? 'none' : `1.5px solid ${l.cardBorder || 'rgba(255,255,255,.15)'}`,
          borderRadius: (l.radius ?? 24) * u,
          padding: layout === 'minimal' ? `${10 * u}px 0` : `${24 * u}px ${28 * u}px`,
          opacity: p,
          transform: `translateX(${(1 - p) * 60 * u}px)`
        }
      },
        h('div', {
          style: {
            flex: 'none', width: 64 * u, height: 64 * u, borderRadius: '50%',
            background: T.accent, color: T.bg1,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 34 * u, fontWeight: 900
          }
        }, itemObj.icon || (i + 1)),
        h('div', { style: { flex: 1, fontSize: (l.fontSize || 46) * u, fontWeight: 700, color: l.color || T.text, lineHeight: 1.4 } }, itemObj.text),
        itemObj.value && h('div', { style: { fontSize: 36 * u, fontWeight: 900, color: T.accent, direction: /[\u0600-\u06FF]/.test(itemObj.value) ? 'rtl' : 'ltr', whiteSpace: 'nowrap' } }, itemObj.value)
      );
    }));
  }

  function LayerStat({ l, T, u, f, fps }) {
    const delayF = Math.round((l.enter?.delay || 0) * fps);
    const p = pr(f, delayF, 34);
    const m = String(l.value || '').match(/^(\D*?)([\d.,]+)(.*)$/);
    const n = m ? parseFloat(m[2].replace(/,/g, '')) : NaN;
    const shown = isNaN(n) ? String(l.value || '') : `${m[1]}${Number.isInteger(n) ? Math.round(n * p).toLocaleString('en-US') : (n * p).toFixed(1)}${m[3]}`;
    const valDir = /[\u0600-\u06FF]/.test(shown) ? 'rtl' : 'ltr';

    if (l.variant === 'bigNumber') {
      return h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: 10 * u } },
        h('div', { style: { fontSize: Math.min(120, l.fontSize || 104) * u, fontWeight: 900, color: l.color || T.accent, direction: valDir, lineHeight: 1.2, textShadow: '0 4px 20px rgba(0,0,0,.7)' } }, shown),
        l.label && h('div', { style: { fontSize: 44 * u, fontWeight: 800, color: T.text, lineHeight: 1.35, textShadow: '0 3px 14px rgba(0,0,0,.75)' } }, l.label),
        l.sub && h('div', { style: { fontSize: 32 * u, color: 'rgba(255,255,255,.85)', lineHeight: 1.35 } }, l.sub)
      );
    }
    const R = 230 * u, S = 2 * R + 50 * u, C = 2 * Math.PI * R;
    return h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' } },
      h('div', { style: { position: 'relative', width: S, height: S, display: 'flex', alignItems: 'center', justifyContent: 'center' } },
        h('svg', { width: S, height: S, viewBox: `0 0 ${S} ${S}`, style: { position: 'absolute', left: 0, top: 0, transform: 'rotate(-90deg)' } },
          h('circle', { cx: S / 2, cy: S / 2, r: R, fill: 'none', stroke: 'rgba(255,255,255,.14)', strokeWidth: 22 * u }),
          h('circle', { cx: S / 2, cy: S / 2, r: R, fill: 'none', stroke: T.accent, strokeWidth: 22 * u, strokeLinecap: 'round', strokeDasharray: C, strokeDashoffset: C * (1 - 0.82 * p) })
        ),
        h('div', { style: { fontSize: 138 * u, fontWeight: 900, direction: valDir, color: l.color || T.text } }, shown)
      ),
      l.label && h('div', { style: { fontSize: 60 * u, fontWeight: 800, marginTop: 34 * u, textAlign: 'center', color: T.text } }, l.label),
      l.sub && h('div', { style: { fontSize: 40 * u, marginTop: 12 * u, textAlign: 'center', color: T.accent } }, l.sub)
    );
  }

  /* ---------- Media Layer (with blur-fill & Ken Burns & Scrim) ---------- */
  function LayerMedia({ l, d, f }) {
    const m = { src: l.src, kind: l.mediaKind || 'image' };
    const life = clamp(f / Math.max(1, d));
    const kb = kenBurnsTransform(l.kenBurns, life);
    const vol = l.volume !== undefined ? l.volume : 1;
    const pos = l.pos || 'center';

    const fgStyle = {
      position: 'absolute', left: 0, top: 0, width: '100%', height: '100%',
      objectFit: l.fit === 'contain' || l.fit === 'blur-fill' ? 'contain' : 'cover',
      objectPosition: pos,
      transform: kb || undefined
    };

    const scrimMap = {
      bottom: 'linear-gradient(180deg, transparent 42%, rgba(0,0,0,.78) 100%)',
      top: 'linear-gradient(180deg, rgba(0,0,0,.72) 0%, transparent 48%)',
      both: 'linear-gradient(180deg, rgba(0,0,0,.62) 0%, transparent 32%, transparent 62%, rgba(0,0,0,.8) 100%)',
      radial: 'radial-gradient(ellipse at center, transparent 40%, rgba(0,0,0,.68) 100%)',
      full: 'rgba(0,0,0,.45)'
    };
    const scrimBg = typeof l.overlayGrad === 'string' ? scrimMap[l.overlayGrad] : null;

    return h('div', { style: { ...fill, overflow: 'hidden' } },
      l.fit === 'blur-fill' && mediaEl(m, { ...cover, objectPosition: pos, filter: 'blur(28px) brightness(.44) saturate(1.2)', transform: 'scale(1.18)' }, 0, { from: l.from, rate: l.rate }),
      mediaEl(m, fgStyle, vol, { from: l.from, rate: l.rate }),
      scrimBg && h('div', { style: { ...fill, background: scrimBg, pointerEvents: 'none' } })
    );
  }

  /* ---------- Single Layer Wrapper ---------- */
  function RenderLayer({ l, T, W, H, u, f, d, fps, hasCaptions }) {
    const a = computeLayerAnim(l, f, d, fps, u);
    const x = l.x ?? 0;
    let y = l.y ?? 0;
    const w = l.w ?? 100, hPct = l.h;
    const isCenter = l.anchor === 'center';
    // Guard against text/stat/list colliding with bottom caption zone
    if (hasCaptions && ['text', 'stat', 'list'].includes(l.kind) && y >= 66) {
      y = l.kind === 'stat' ? 54 : 58;
    }

    const boxStyle = {
      position: 'absolute',
      left: `${x}%`,
      top: `${y}%`,
      width: `${w}%`,
      height: hPct !== undefined ? `${hPct}%` : undefined,
      zIndex: l.z ?? undefined,
      opacity: a.op,
      borderRadius: l.radius ? `${l.radius * u}px` : undefined,
      border: l.border && l.kind !== 'shape' ? `${(l.border.width || 2) * u}px solid ${l.border.color}` : undefined,
      boxShadow: l.shadow === true ? '0 20px 55px rgba(0,0,0,.5)' : (typeof l.shadow === 'string' ? l.shadow : undefined),
      overflow: l.kind === 'media' || l.radius ? 'hidden' : undefined,
      mixBlendMode: l.blend || undefined,
      clipPath: a.clipPath,
      filter: [l.filter, a.blurPx ? `blur(${a.blurPx}px)` : ''].filter(Boolean).join(' ') || undefined,
      transform: [
        isCenter ? 'translate(-50%, -50%)' : '',
        (a.tx || a.ty) ? `translate(${a.tx}px, ${a.ty}px)` : '',
        a.sc !== 1 ? `scale(${a.sc})` : '',
        a.rot ? `rotate(${a.rot}deg)` : ''
      ].filter(Boolean).join(' ') || undefined
    };

    let content = null;
    if (l.kind === 'media') content = h(LayerMedia, { l, d, f });
    else if (l.kind === 'text') content = h(LayerText, { l, T, u, f, fps, pe: a.pe });
    else if (l.kind === 'svg') content = h(LayerSvg, { l, T, f, fps });
    else if (l.kind === 'shape') content = h(LayerShape, { l, T, u, f, W, H, pe: a.pe });
    else if (l.kind === 'list') content = h(LayerList, { l, T, u, f, fps });
    else if (l.kind === 'stat') content = h(LayerStat, { l, T, u, f, fps });

    return h('div', { style: boxStyle }, content);
  }

  /* ---------- Legacy Scene Templates Fallback ---------- */
  const rise = (p, px) => ({ opacity: p, transform: `translateY(${(1 - p) * px}px)` });
  const bar = (T, p, u) => h('div', { style: { width: p * 220 * u, height: 10 * u, background: T.accent, borderRadius: 10, margin: `${36 * u}px auto` } });
  const LEGACY = {
    title({ s, T, u, f, W, H }) {
      const words = String(s.title || '').split(' ');
      return h('div', { style: fill }, s.media && mediaEl(s.media, { ...cover, transform: `scale(${1 + f * 0.0007})` }, s.volume ?? 1), s.media && h('div', { style: { ...fill, background: 'rgba(0,0,0,.52)' } }),
        h('div', { style: { ...center, padding: 80 * u } },
          s.kicker && h('div', { style: { ...rise(pr(f, 0, 16), 30), fontSize: 46 * u, fontWeight: 700, color: T.accent, marginBottom: 30 * u, textAlign: 'center' } }, s.kicker),
          h('div', { style: { fontSize: (W > H ? 124 : 136) * u, fontWeight: 900, lineHeight: 1.25, textAlign: 'center', display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: `0 ${30 * u}px` } },
            words.map((w, i) => { const p = pr(f, 8 + i * 5, 14); return h('span', { key: i, style: { display: 'inline-block', opacity: p, transform: `translateY(${(1 - p) * 60}px) scale(${0.9 + 0.1 * p})` } }, w); })),
          bar(T, pr(f, 20, 24), u),
          s.subtitle && h('div', { style: { ...rise(pr(f, 26, 18), 30), fontSize: 58 * u, lineHeight: 1.6, textAlign: 'center', opacity: pr(f, 26, 18) * 0.92 } }, s.subtitle)));
    },
    bullets({ s, T, u, f }) {
      return h('div', { style: { ...center, padding: `${90 * u}px ${70 * u}px`, alignItems: 'stretch', gap: 34 * u } },
        h('div', { style: { ...rise(pr(f, 0, 16), 40), fontSize: 96 * u, fontWeight: 900, lineHeight: 1.3, marginBottom: 20 * u } }, s.title),
        (s.items || []).map((t, i) => {
          const p = pr(f, 14 + i * 12, 16);
          return h('div', { key: i, style: { display: 'flex', alignItems: 'center', gap: 32 * u, background: 'rgba(255,255,255,.1)', border: '2px solid rgba(255,255,255,.16)', borderRadius: 36 * u, padding: `${34 * u}px ${38 * u}px`, opacity: p, transform: `translateX(${(1 - p) * 120 * u}px)` } },
            h('div', { style: { flex: 'none', width: 84 * u, height: 84 * u, borderRadius: '50%', background: T.accent, color: T.bg1, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 46 * u, fontWeight: 900 } }, i + 1),
            h('div', { style: { fontSize: 60 * u, fontWeight: 700, lineHeight: 1.45 } }, t));
        }));
    },
    media({ s, T, u, f, d }) {
      return h('div', { style: fill }, mediaEl(s.media, { ...cover, transform: `scale(${1 + 0.14 * f / d})` }, s.volume ?? 1),
        h('div', { style: { ...fill, background: 'linear-gradient(180deg, rgba(0,0,0,.05) 40%, rgba(0,0,0,.8))' } }),
        s.caption && h('div', { style: { position: 'absolute', left: 70 * u, right: 70 * u, bottom: 150 * u, fontSize: 80 * u, fontWeight: 900, lineHeight: 1.35, textAlign: 'center', textShadow: '0 6px 30px rgba(0,0,0,.6)', ...rise(pr(f, 10, 18), 70) } }, s.caption, bar(T, pr(f, 24, 20), u)));
    },
    stat({ s, T, u, f }) { return h(LayerStat, { l: { value: s.value, label: s.label, sub: s.sub }, T, u, f, fps: 30 }); },
    quote({ s, T, u, f }) {
      return h('div', { style: { ...center, padding: 90 * u } },
        h('div', { style: { fontSize: 320 * u, lineHeight: 0.6, color: T.accent, fontWeight: 900, height: 160 * u, opacity: pr(f, 0, 16) } }, '\u201D'),
        h('div', { style: { ...rise(pr(f, 8, 22), 50), fontSize: 76 * u, fontWeight: 700, lineHeight: 1.6, textAlign: 'center', marginTop: 40 * u } }, s.text),
        bar(T, pr(f, 26, 20), u),
        s.author && h('div', { style: { ...rise(pr(f, 30, 16), 30), fontSize: 52 * u, color: T.accent, fontWeight: 700 } }, s.author));
    },
    split({ s, T, u, f, W, H, d }) {
      const land = W > H;
      return h('div', { style: { ...fill, display: 'flex', flexDirection: land ? 'row' : 'column' } },
        h('div', { style: { flex: land ? '0 0 52%' : '0 0 50%', position: 'relative', overflow: 'hidden', borderRadius: land ? 0 : `0 0 ${70 * u}px ${70 * u}px` } },
          mediaEl(s.media, { ...cover, transform: `scale(${1 + 0.12 * f / d})` }, s.volume ?? 1)),
        h('div', { style: { flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: `${50 * u}px ${70 * u}px` } },
          h('div', { style: { ...rise(pr(f, 6, 16), 40), fontSize: 84 * u, fontWeight: 900, lineHeight: 1.3 } }, s.title),
          h('div', { style: { width: pr(f, 14, 20) * 200 * u, height: 10 * u, background: T.accent, borderRadius: 10, margin: `${30 * u}px 0` } }),
          s.text && h('div', { style: { ...rise(pr(f, 18, 18), 30), fontSize: 52 * u, lineHeight: 1.65, opacity: pr(f, 18, 18) * 0.92 } }, s.text)));
    },
    clip({ s, u, f }) {
      return h('div', { style: fill }, mediaEl(s.media, cover, s.volume ?? 1, { from: s.from, rate: s.speed }),
        s.caption && h('div', { style: { position: 'absolute', left: 60 * u, right: 60 * u, bottom: 160 * u, textAlign: 'center', fontSize: 66 * u, fontWeight: 900, textShadow: '0 4px 24px rgba(0,0,0,.8)', ...rise(pr(f, 6, 14), 40) } }, s.caption));
    },
    outro({ s, T, u, f }) {
      const p = pr(f, 22, 16);
      return h('div', { style: { ...center, padding: 80 * u } },
        h('div', { style: { ...rise(pr(f, 0, 18), 60), fontSize: 128 * u, fontWeight: 900, lineHeight: 1.3, textAlign: 'center' } }, s.title),
        s.subtitle && h('div', { style: { ...rise(pr(f, 12, 18), 30), fontSize: 58 * u, marginTop: 30 * u, textAlign: 'center', lineHeight: 1.6, opacity: pr(f, 12, 18) * 0.9 } }, s.subtitle),
        s.cta && h('div', { style: { marginTop: 70 * u, background: T.accent, color: T.bg1, fontSize: 62 * u, fontWeight: 900, padding: `${30 * u}px ${80 * u}px`, borderRadius: 999, opacity: p, transform: `scale(${(0.8 + 0.2 * p) * (1 + 0.04 * Math.sin(f / 6) * p)})`, boxShadow: `0 20px 60px ${T.accent}66` } }, s.cta));
    }
  };

  /* ---------- Scene Transition & Grade Wrapper ---------- */
  function SceneView({ s, d, T, W, H, u, fps, grade, hasCaptions }) {
    const f = env.useFrame();
    const kind = s.transition || 'cut';
    const L = kind === 'cut' ? 1 : 10;
    const p = clamp(f / L);
    const e = easeOut(p);
    const st = { ...fill, opacity: 1 };

    if (kind === 'fade') st.opacity = p;
    else if (kind === 'slide' || kind === 'slideLeft') { st.transform = `translateX(${(1 - e) * W * 0.55}px)`; st.opacity = Math.min(1, p * 3); }
    else if (kind === 'slideRight') { st.transform = `translateX(${-(1 - e) * W * 0.55}px)`; st.opacity = Math.min(1, p * 3); }
    else if (kind === 'slideUp') { st.transform = `translateY(${(1 - e) * H * 0.45}px)`; st.opacity = Math.min(1, p * 3); }
    else if (kind === 'zoom') { st.transform = `scale(${1.16 - 0.16 * e})`; st.opacity = Math.min(1, p * 2.5); }
    else if (kind === 'zoomOut') { st.transform = `scale(${0.86 + 0.14 * e})`; st.opacity = Math.min(1, p * 2.5); }
    else if (kind === 'wipe') st.clipPath = `inset(0 ${(1 - e) * 100}% 0 0)`;
    else if (kind === 'blurFade') { st.opacity = p; st.filter = f < L ? `blur(${(1 - e) * 14}px)` : undefined; }

    const hasCustomLayers = Array.isArray(s.layers) && s.layers.length > 0;
    const body = hasCustomLayers
      ? h('div', { style: fill },
          h(SceneBg, { bg: s.bg, T, f, W, H }),
          s.layers.map((l, idx) => h(RenderLayer, { key: idx, l, T, W, H, u, f, d, fps, hasCaptions }))
        )
      : (LEGACY[s.type] || LEGACY.title)({ s, T, W, H, u, f, d });

    return h('div', { style: st },
      h('div', { style: { ...fill, filter: GR[s.grade || grade] || undefined } }, body),
      kind === 'flash' && f < 8 && h('div', { style: { ...fill, background: '#fff', opacity: (1 - f / 8) * 0.8, pointerEvents: 'none' } })
    );
  }

  /* ---------- Viral & Documentary Captions ---------- */
  function CapView({ c, t, fps, u, W, H, T, styleName }) {
    const p = pr((t - c.from) * fps, 0, 5);
    const words = String(c.text || '').split(/\s+/).filter(Boolean);
    const prog = clamp((t - c.from) / Math.max(0.15, c.to - c.from));
    const activeIdx = Math.min(words.length - 1, Math.floor(prog * words.length));
    const bottomPos = (W > H ? 0.05 : 0.065) * H;
    const fs = (W > H ? 48 : 54) * u;

    if (styleName === 'viral' || styleName === 'karaoke') {
      return h('div', { style: { position: 'absolute', left: 48 * u, right: 48 * u, bottom: bottomPos, display: 'flex', justifyContent: 'center', pointerEvents: 'none', zIndex: 80 } },
        h('div', {
          style: {
            display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: `${8 * u}px ${14 * u}px`,
            maxWidth: '92%', direction: 'rtl',
            opacity: p, transform: `scale(${0.92 + 0.08 * p})`
          }
        }, words.map((w, i) => {
          const isCur = i === activeIdx;
          const isPassed = i <= activeIdx;
          const isHl = c.highlight && c.highlight.includes(w);
          return h('span', {
            key: i,
            style: {
              fontSize: fs, fontWeight: 900, lineHeight: 1.35,
              padding: styleName === 'viral' && isCur ? `${4 * u}px ${14 * u}px` : `${4 * u}px ${4 * u}px`,
              borderRadius: 14 * u,
              background: styleName === 'viral' && isCur ? (T.accent2 || '#dc2626') : 'transparent',
              color: styleName === 'karaoke' ? (isPassed ? T.accent : 'rgba(255,255,255,.55)') : (isHl ? T.accent : '#ffffff'),
              transform: styleName === 'viral' && isCur ? 'scale(1.08)' : 'scale(1)',
              textShadow: `0 ${4 * u}px ${16 * u}px rgba(0,0,0,.95), 0 0 ${6 * u}px rgba(0,0,0,.95)`,
              WebkitTextStroke: `${2.2 * u}px rgba(0,0,0,.85)`
            }
          }, w);
        }))
      );
    }

    if (styleName === 'bold') {
      return h('div', { style: { position: 'absolute', left: 0, right: 0, bottom: bottomPos, display: 'flex', justifyContent: 'center', pointerEvents: 'none', zIndex: 80 } },
        h('div', {
          style: {
            maxWidth: '88%', textAlign: 'center', fontSize: fs, fontWeight: 900, lineHeight: 1.4,
            padding: `${12 * u}px ${32 * u}px`, borderRadius: 22 * u,
            background: 'rgba(10,14,22,.76)', border: `2px solid ${T.accent}66`, color: '#fff',
            textShadow: '0 3px 12px rgba(0,0,0,.7)', opacity: p, transform: `scale(${0.92 + 0.08 * p})`
          }
        }, renderStyledText(c.text, c.highlight, T.accent, T))
      );
    }

    // Default 'doc' / 'minimal' — crisp editorial outline + subtle glow, no ugly black pill
    return h('div', { style: { position: 'absolute', left: 56 * u, right: 56 * u, bottom: bottomPos, display: 'flex', justifyContent: 'center', pointerEvents: 'none', zIndex: 80 } },
      h('div', {
        style: {
          maxWidth: '92%', textAlign: 'center', fontSize: (W > H ? 48 : 56) * u, fontWeight: 900, lineHeight: 1.35,
          color: '#ffffff',
          textShadow: `0 ${4 * u}px ${18 * u}px rgba(0,0,0,.98), 0 0 ${10 * u}px rgba(0,0,0,.95)`,
          WebkitTextStroke: `${2.2 * u}px rgba(0,0,0,.85)`,
          opacity: p, transform: `translateY(${(1 - p) * 14 * u}px)`
        }
      }, renderStyledText(c.text, c.highlight, T.accent2 || '#22d3ee', T))
    );
  }

  /* ---------- Global Cinema Overlays (Grain, Vignette, Letterbox, Progress, Badge) ---------- */
  function GlobalOverlays({ spec, f, totalFrames, W, H, u, T }) {
    const ov = spec.overlay || {};
    const prog = clamp(f / Math.max(1, totalFrames - 1));
    const grainShift = (Math.floor(f / 2) * 37) % 120;

    return h('div', { style: { ...fill, pointerEvents: 'none', zIndex: 90 } },
      ov.vignette && h('div', {
        style: {
          ...fill,
          background: `radial-gradient(ellipse at center, transparent 52%, rgba(0,0,0,${typeof ov.vignette === 'number' ? ov.vignette : 0.42}))`
        }
      }),
      ov.grain && h('div', {
        style: {
          ...fill,
          opacity: typeof ov.grain === 'number' ? ov.grain : 0.06,
          backgroundImage: 'radial-gradient(rgba(255,255,255,.7) 1px, transparent 0), radial-gradient(rgba(0,0,0,.7) 1px, transparent 0)',
          backgroundSize: '5px 5px',
          backgroundPosition: `${grainShift}px ${grainShift * 0.7}px, ${grainShift + 2}px ${grainShift + 3}px`
        }
      }),
      ov.letterbox && h(React.Fragment, null,
        h('div', { style: { position: 'absolute', left: 0, right: 0, top: 0, height: H * 0.08, background: '#000' } }),
        h('div', { style: { position: 'absolute', left: 0, right: 0, bottom: 0, height: H * 0.08, background: '#000' } })
      ),
      ov.progressBar && h('div', {
        style: {
          position: 'absolute', left: 0, right: 0,
          ...(ov.progressBar?.position === 'bottom' ? { bottom: 0 } : { top: 0 }),
          height: (ov.progressBar?.height || 8) * u,
          background: 'rgba(255,255,255,.15)'
        }
      }, h('div', {
        style: {
          width: `${prog * 100}%`, height: '100%',
          background: ov.progressBar?.color || T.accent
        }
      }))
    );
  }

  function Video({ spec }) {
    const { width: W, height: H, fps, durationInFrames } = env.useCfg();
    const f = env.useFrame();
    const u = Math.min(W, H) / 1080;
    const T = spec.theme || { bg1: '#070b14', bg2: '#0f1626', accent: '#22d3ee', accent2: '#7c5cff', text: '#eef2fb' };
    const t = f / fps;

    const hasCaptions = (spec.captions || []).length > 0;
    let from = 0;
    const seqs = (spec.scenes || []).map((s, i) => {
      const d = Math.max(1, Math.round((s.duration || 4) * fps));
      const el = h(env.Sequence, { key: i, from, durationInFrames: d },
        h(SceneView, { s, d, T, W, H, u, fps, grade: spec.grade, hasCaptions })
      );
      from += d;
      return el;
    });

    const cap = (spec.captions || []).find(c => t >= c.from && t < c.to);
    const hasCustomFirst = Array.isArray(spec.scenes?.[0]?.layers);

    return h('div', {
      style: {
        position: 'relative', width: W, height: H, overflow: 'hidden',
        direction: 'rtl', fontFamily: FONT, color: T.text, background: T.bg1
      }
    },
      !hasCustomFirst && h(SceneBg, { T, f, W, H }),
      seqs,
      cap && h(CapView, { c: cap, t, fps, u, W, H, T, styleName: spec.captionStyle || 'doc' }),
      h(GlobalOverlays, { spec, f, totalFrames: durationInFrames, W, H, u, T }),
      spec.narration && h(env.Audio, { src: spec.narration.src, volume: spec.narration.volume ?? 1, from: spec.narration.from || 0 }),
      spec.music && h(env.Audio, {
        src: spec.music.src,
        volume: frame => computeMusicVolume(spec, frame, fps, durationInFrames)
      }),
      (spec.sfx || []).map((x, i) =>
        h(env.Sequence, { key: 'x' + i, from: Math.round(x.at * fps), durationInFrames: Math.round(2.2 * fps) },
          h(env.Audio, { src: `assets/sfx-${x.kind}.wav`, volume: x.volume ?? 0.25 })
        )
      )
    );
  }
  return Video;
}
