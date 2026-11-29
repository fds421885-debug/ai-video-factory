// Shared scene templates: used by the browser preview AND by Remotion (single source of truth).
// makeVideo(React, env) -> component Video({spec}). No JSX, no imports, so it runs anywhere.
export function specMeta(spec) {
  const fps = spec.fps || 30;
  const [width, height] = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] }[spec.format] || [1080, 1920];
  const durationInFrames = Math.max(1, spec.scenes.reduce((a, s) => a + Math.round(s.duration * fps), 0));
  return { fps, width, height, durationInFrames };
}

export function makeVideo(React, env) {
  const h = React.createElement;
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const pr = (f, start, len) => 1 - Math.pow(1 - clamp((f - start) / len), 3);
  const FONT = '"Noto Kufi Arabic","Noto Sans Arabic","Segoe UI",Tahoma,Arial,sans-serif';
  const fill = { position: 'absolute', left: 0, top: 0, width: '100%', height: '100%' };
  const center = { ...fill, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' };
  const cover = { position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', objectFit: 'cover' };
  const rise = (p, px) => ({ opacity: p, transform: `translateY(${(1 - p) * px}px)` });
  const mediaEl = (m, style, vol, trim) => (m ? h(m.kind === 'video' ? env.Video : env.Img, { src: m.src, style, volume: vol || 0, from: trim?.from || 0, rate: trim?.rate || 1 }) : null);
  const bar = (T, p, u) => h('div', { style: { width: p * 220 * u, height: 10 * u, background: T.accent, borderRadius: 10, margin: `${36 * u}px auto` } });

  function Bg({ T, f, W, H }) {
    const blob = (i, c, sz, op) => h('div', { key: i, style: { position: 'absolute', width: sz, height: sz, opacity: op, background: `radial-gradient(circle, ${c} 0%, transparent 68%)`,
      left: W * (0.2 + 0.6 * (0.5 + 0.5 * Math.sin(f / 70 + i * 2.1))) - sz / 2, top: H * (0.15 + 0.7 * (0.5 + 0.5 * Math.cos(f / 85 + i * 1.7))) - sz / 2 } });
    return h('div', { style: { ...fill, background: `linear-gradient(${135 + Math.sin(f / 90) * 25}deg, ${T.bg1}, ${T.bg2})` } },
      blob(0, T.accent, W * 0.9, 0.32), blob(1, T.bg2, W * 1.2, 0.6), blob(2, T.accent, W * 0.6, 0.22),
      h('div', { style: { ...fill, background: 'radial-gradient(ellipse at center, transparent 55%, rgba(0,0,0,.45))' } }));
  }

  const TPL = {
    title({ s, T, u, f, W, H }) {
      const words = String(s.title || '').split(' ');
      return h('div', { style: fill }, s.media && mediaEl(s.media, { ...cover, transform: `scale(${1 + f * 0.0007})` }), s.media && h('div', { style: { ...fill, background: 'rgba(0,0,0,.55)' } }),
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
        (s.items || []).map((t, i) => { const p = pr(f, 14 + i * 12, 16);
          return h('div', { key: i, style: { display: 'flex', alignItems: 'center', gap: 32 * u, background: 'rgba(255,255,255,.1)', border: '2px solid rgba(255,255,255,.16)', borderRadius: 36 * u, padding: `${34 * u}px ${38 * u}px`, opacity: p, transform: `translateX(${(1 - p) * 120 * u}px)` } },
            h('div', { style: { flex: 'none', width: 84 * u, height: 84 * u, borderRadius: '50%', background: T.accent, color: T.bg1, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 46 * u, fontWeight: 900 } }, i + 1),
            h('div', { style: { fontSize: 60 * u, fontWeight: 700, lineHeight: 1.45 } }, t)); }));
    },
    media({ s, T, u, f, d }) {
      return h('div', { style: fill }, mediaEl(s.media, { ...cover, transform: `scale(${1 + 0.14 * f / d})` }, s.volume),
        h('div', { style: { ...fill, background: 'linear-gradient(180deg, rgba(0,0,0,.05) 40%, rgba(0,0,0,.8))' } }),
        s.caption && h('div', { style: { position: 'absolute', left: 70 * u, right: 70 * u, bottom: 150 * u, fontSize: 80 * u, fontWeight: 900, lineHeight: 1.35, textAlign: 'center', textShadow: '0 6px 30px rgba(0,0,0,.6)', ...rise(pr(f, 10, 18), 70) } }, s.caption, bar(T, pr(f, 24, 20), u)));
    },
    stat({ s, T, u, f }) {
      const m = String(s.value || '').match(/^(\D*?)([\d.,]+)(.*)$/); const n = m ? parseFloat(m[2].replace(/,/g, '')) : NaN; const p = pr(f, 6, 40);
      const shown = isNaN(n) ? String(s.value || '') : `${m[1]}${Number.isInteger(n) ? Math.round(n * p).toLocaleString('en-US') : (n * p).toFixed(1)}${m[3]}`;
      const R = 300 * u, S = 2 * R + 60 * u, C = 2 * Math.PI * R;
      return h('div', { style: center },
        h('div', { style: { position: 'relative', width: S, height: S, display: 'flex', alignItems: 'center', justifyContent: 'center' } },
          h('svg', { width: S, height: S, viewBox: `0 0 ${S} ${S}`, style: { position: 'absolute', left: 0, top: 0, transform: 'rotate(-90deg)' } },
            h('circle', { cx: S / 2, cy: S / 2, r: R, fill: 'none', stroke: 'rgba(255,255,255,.12)', strokeWidth: 26 * u }),
            h('circle', { cx: S / 2, cy: S / 2, r: R, fill: 'none', stroke: T.accent, strokeWidth: 26 * u, strokeLinecap: 'round', strokeDasharray: C, strokeDashoffset: C * (1 - 0.78 * p) })),
          h('div', { style: { fontSize: 190 * u, fontWeight: 900, direction: 'ltr' } }, shown)),
        h('div', { style: { ...rise(pr(f, 22, 16), 40), fontSize: 74 * u, fontWeight: 800, marginTop: 56 * u, textAlign: 'center', padding: `0 ${70 * u}px`, lineHeight: 1.4 } }, s.label),
        s.sub && h('div', { style: { ...rise(pr(f, 32, 16), 30), fontSize: 50 * u, marginTop: 20 * u, textAlign: 'center', padding: `0 ${70 * u}px`, color: T.accent } }, s.sub));
    },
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
          mediaEl(s.media, { ...cover, transform: `scale(${1 + 0.12 * f / d})` }, s.volume)),
        h('div', { style: { flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: `${50 * u}px ${70 * u}px` } },
          h('div', { style: { ...rise(pr(f, 6, 16), 40), fontSize: 84 * u, fontWeight: 900, lineHeight: 1.3 } }, s.title),
          h('div', { style: { width: pr(f, 14, 20) * 200 * u, height: 10 * u, background: T.accent, borderRadius: 10, margin: `${30 * u}px 0` } }),
          s.text && h('div', { style: { ...rise(pr(f, 18, 18), 30), fontSize: 52 * u, lineHeight: 1.65, opacity: pr(f, 18, 18) * 0.92 } }, s.text)));
    },
    clip({ s, T, u, f }) {
      return h('div', { style: fill }, mediaEl(s.media, cover, s.volume, { from: s.from, rate: s.speed }),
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

  const TR = ['fade', 'slide', 'zoom', 'wipe', 'flash'];
  const GR = { cinematic: 'contrast(1.12) saturate(1.12) brightness(.96)', warm: 'sepia(.2) saturate(1.2) contrast(1.06)', cool: 'hue-rotate(-10deg) saturate(1.08) contrast(1.06)', bw: 'grayscale(1) contrast(1.15)' };
  function SceneView({ s, d, T, W, H, u, i, grade }) {
    const f = env.useFrame();
    const kind = s.transition || TR[i % TR.length], L = kind === 'cut' ? 1 : 12, p = clamp(f / L), e = 1 - Math.pow(1 - p, 3);
    const st = { ...fill, opacity: 1 };
    if (kind === 'fade') st.opacity = p;
    if (kind === 'slide') { st.transform = `translateX(${(1 - e) * W * 0.6}px)`; st.opacity = Math.min(1, p * 3); }
    if (kind === 'zoom') { st.transform = `scale(${1.18 - 0.18 * e})`; st.opacity = Math.min(1, p * 2.5); }
    if (kind === 'wipe') st.clipPath = `inset(0 ${(1 - e) * 100}% 0 0)`;
    if (s.type !== 'clip') st.opacity = Math.min(st.opacity, clamp((d - f) / 6));
    const C = TPL[s.type] || TPL.title;
    return h('div', { style: st },
      h('div', { style: { ...fill, filter: GR[grade] || 'none' } }, C({ s, T, W, H, u, f, d })),
      grade === 'cinematic' && h('div', { style: { ...fill, background: 'radial-gradient(ellipse at center, transparent 60%, rgba(0,0,0,.35))' } }),
      kind === 'flash' && f < 9 && h('div', { style: { ...fill, background: '#fff', opacity: (1 - f / 9) * 0.85 } }));
  }

  function CapView({ c, t, fps, u, W, H }) {
    const p = pr((t - c.from) * fps, 0, 6);
    return h('div', { style: { position: 'absolute', left: 0, right: 0, bottom: (W > H ? 0.1 : 0.13) * H, display: 'flex', justifyContent: 'center', pointerEvents: 'none' } },
      h('div', { style: { maxWidth: '88%', textAlign: 'center', fontSize: (W > H ? 58 : 66) * u, fontWeight: 900, lineHeight: 1.45, padding: `${12 * u}px ${34 * u}px`, borderRadius: 26 * u, background: 'rgba(0,0,0,.58)', color: '#fff', textShadow: '0 3px 14px rgba(0,0,0,.7)', opacity: p, transform: `scale(${0.9 + 0.1 * p})` } }, c.text));
  }

  function Video({ spec }) {
    const { width: W, height: H, fps } = env.useCfg();
    const f = env.useFrame(); const u = Math.min(W, H) / 1080; const T = spec.theme, t = f / fps;
    let from = 0;
    const seqs = spec.scenes.map((s, i) => { const d = Math.max(1, Math.round(s.duration * fps));
      const el = h(env.Sequence, { key: i, from, durationInFrames: d }, h(SceneView, { s, d, T, W, H, u, i, grade: spec.grade })); from += d; return el; });
    const cap = (spec.captions || []).find(c => t >= c.from && t < c.to);
    return h('div', { style: { position: 'relative', width: W, height: H, overflow: 'hidden', direction: 'rtl', fontFamily: FONT, color: T.text, background: T.bg1 } },
      h(Bg, { T, f, W, H }), seqs, cap && h(CapView, { c: cap, t, fps, u, W, H }),
      spec.narration && h(env.Audio, { src: spec.narration.src, volume: spec.narration.volume, from: spec.narration.from }),
      spec.music && h(env.Audio, { src: spec.music.src, volume: spec.music.volume }),
      (spec.sfx || []).map((x, i) => h(env.Sequence, { key: 'x' + i, from: Math.round(x.at * fps), durationInFrames: Math.round(2.5 * fps) }, h(env.Audio, { src: `assets/sfx-${x.kind}.wav`, volume: x.volume }))));
  }
  return Video;
}
