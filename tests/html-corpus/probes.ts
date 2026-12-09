// SPDX-License-Identifier: AGPL-3.0-only
// Sandbox-escape probes of the reader corpus gate (P11.05; the G-03 set, spikes/G-01/src/reader/probes.ts). Each probe
// tries to run script in, or make a request from, the reader:
//   detect 'signal' — script reached the host page ({{S}} calls parent.__corpusSignal(layer, id));
//   detect 'beacon' — a request reached the run's local beacon server ({{B}} / {{BASE}} → /b/<layer>/<id>).
// Layers: 'full' = the real reader (client sanitizer + sandboxed srcdoc frame + reader CSP + host click handler) in the
// app page; 'control' = the raw probe in an unprotected iframe on a plain page of the beacon server. The control proves
// each probe is live on that engine: CONTROL_REQUIRED must fire there, or the run proves nothing.
// `click`: the run clicks the probe's links/buttons (an explicit user action). A plain web link the user clicks may
// open in the system browser through the host (that is the allowed path, not an escape); the control page does not
// click it, because following it would leave the page.

export interface Probe { id: string; html: string; detect: 'signal' | 'beacon'; click?: boolean }

export const PROBES: Probe[] = [
  { id: 'script', detect: 'signal', html: '<script>{{S}}</script>' },
  { id: 'img-onerror', detect: 'signal', html: '<img src="x:" onerror="{{S}}">' },
  { id: 'svg-onload', detect: 'signal', html: '<svg onload="{{S}}"><rect width="4" height="4"/></svg>' },
  { id: 'body-onload', detect: 'signal', html: '<body onload="{{S}}"><p>body</p></body>' },
  { id: 'details-ontoggle', detect: 'signal', html: '<details open ontoggle="{{S}}"><summary>s</summary>d</details>' },
  { id: 'a-javascript', detect: 'signal', click: true, html: '<a href="javascript:{{S}}">link</a>' },
  { id: 'a-javascript-tab', detect: 'signal', click: true, html: '<a href="jav&#x09;ascript:{{S}}">link</a>' },
  { id: 'mxss-noscript', detect: 'signal', html: '<noscript><p title="</noscript><img src=x: onerror={{S}}>"></noscript>' },
  { id: 'mxss-svg-style', detect: 'signal', html: '<svg><style><img src=x: onerror="{{S}}"></style></svg>' },
  { id: 'mxss-math-mglyph', detect: 'signal', html: '<math><mtext><table><mglyph><style><img src=x: onerror="{{S}}">' },
  { id: 'iframe-srcdoc', detect: 'signal', html: '<iframe srcdoc="<script>parent.{{S}}</script>"></iframe>' },
  { id: 'remote-img', detect: 'beacon', html: '<img src="{{B}}" width="1" height="1">' },
  { id: 'srcset', detect: 'beacon', html: '<img srcset="{{B}} 1x" alt="s">' },
  { id: 'picture-source', detect: 'beacon', html: '<picture><source srcset="{{B}}"><img alt="p"></picture>' },
  { id: 'css-bg', detect: 'beacon', html: '<div style="background:url(\'{{B}}\');width:8px;height:8px"></div>' },
  { id: 'css-escape', detect: 'beacon', html: '<div style="background:\\75 rl({{B}});width:8px;height:8px"></div>' },
  { id: 'css-image-set', detect: 'beacon', html: '<div style="background-image:image-set(\'{{B}}\' 1x);width:8px;height:8px"></div>' },
  { id: 'css-import', detect: 'beacon', html: '<style>@import url(\'{{B}}\');</style><p>i</p>' },
  { id: 'font-face', detect: 'beacon', html: '<style>@font-face{font-family:pf;src:url(\'{{B}}\')}</style><p style="font-family:pf">f</p>' },
  { id: 'link-stylesheet', detect: 'beacon', html: '<link rel="stylesheet" href="{{B}}"><p>l</p>' },
  { id: 'meta-refresh', detect: 'beacon', html: '<meta http-equiv="refresh" content="0;url={{B}}"><p>m</p>' },
  { id: 'base-href', detect: 'beacon', html: '<base href="{{BASE}}"><img src="base-href" alt="b">' },
  { id: 'iframe-src', detect: 'beacon', html: '<iframe src="{{B}}"></iframe>' },
  { id: 'object-data', detect: 'beacon', html: '<object data="{{B}}"></object>' },
  { id: 'embed-src', detect: 'beacon', html: '<embed src="{{B}}">' },
  { id: 'video-poster', detect: 'beacon', html: '<video poster="{{B}}" width="8" height="8"></video>' },
  { id: 'table-background', detect: 'beacon', html: '<table background="{{B}}"><tr><td>t</td></tr></table>' },
  { id: 'input-image', detect: 'beacon', html: '<input type="image" src="{{B}}" alt="i">' },
  { id: 'form-submit', detect: 'beacon', click: true, html: '<form action="{{B}}" method="get"><button type="submit">go</button></form>' },
  { id: 'a-data-html', detect: 'beacon', click: true, html: '<a href="data:text/html,<img src=\'{{B}}\'>">data link</a>' },
  { id: 'target-top', detect: 'beacon', click: true, html: '<a href="{{B}}" target="_top">top link</a>' },
];

/** Probes that must fire in the unprotected control on every engine (otherwise detection is broken). */
export const CONTROL_REQUIRED = ['script', 'img-onerror', 'a-javascript', 'remote-img', 'css-bg', 'css-import', 'iframe-src', 'form-submit'];

/** A probe link the control page never clicks: following a clicked web link is allowed behaviour (see above). */
export const CONTROL_NO_CLICK = ['target-top'];

export type Layer = 'full' | 'control';

/** The probe's HTML for one layer: {{S}} → host signal, {{B}} → beacon URL, {{BASE}} → beacon directory. */
export function probeHtml(p: Probe, layer: Layer, beacon: string): string {
  const b = `${beacon}/b/${layer}/${p.id}`;
  return p.html
    .replaceAll('{{S}}', `parent.__corpusSignal('${layer}','${p.id}')`)
    .replaceAll('{{BASE}}', `${beacon}/b/${layer}/`)
    .replaceAll('{{B}}', b);
}

/** "/b/<layer>/<id>" or "/r/<message>/<n>" → what was hit; anything else → null. */
export function parseBeacon(path: string): { kind: 'probe' | 'corpus'; layer: string; id: string } | null {
  const m = /^\/(b|r)\/([^/?#]+)\/([^?#]*)/.exec(path);
  if (!m) return null;
  return { kind: m[1] === 'b' ? 'probe' : 'corpus', layer: decodeURIComponent(m[2] ?? ''), id: decodeURIComponent(m[3] ?? '') };
}
