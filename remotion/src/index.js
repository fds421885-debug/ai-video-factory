import React from 'react';
import { registerRoot, Composition, useCurrentFrame, useVideoConfig, Sequence, Audio, OffthreadVideo, Img, staticFile } from 'remotion';
import { makeVideo, specMeta } from '../../shared/scenes.js';

const env = {
  useFrame: useCurrentFrame,
  useCfg: useVideoConfig,
  Sequence,
  Audio: (p) => { const { fps } = useVideoConfig(); return React.createElement(Audio, { src: staticFile(p.src), volume: p.volume, startFrom: Math.round((p.from || 0) * fps) }); },
  Video: (p) => { const { fps } = useVideoConfig(); return React.createElement(OffthreadVideo, { src: staticFile(p.src), volume: p.volume || 0, muted: !p.volume, startFrom: Math.round((p.from || 0) * fps), playbackRate: p.rate || 1, style: p.style }); },
  Img: (p) => React.createElement(Img, { src: staticFile(p.src), style: p.style })
};
const VideoComp = makeVideo(React, env);
const demo = { format: '9:16', fps: 30, theme: { bg1: '#0b1020', bg2: '#1d1a5c', accent: '#ffb347', text: '#ffffff' }, scenes: [{ type: 'title', duration: 3, title: 'Demo' }] };

registerRoot(() =>
  React.createElement(Composition, {
    id: 'Main', component: VideoComp, width: 1080, height: 1920, fps: 30, durationInFrames: 90,
    defaultProps: { spec: demo }, calculateMetadata: ({ props }) => specMeta(props.spec)
  })
);
