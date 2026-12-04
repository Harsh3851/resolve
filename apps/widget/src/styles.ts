/*
 * Widget styles, applied as a constructable stylesheet inside the shadow root (no <style>
 * element and no style attributes, so host pages without 'unsafe-inline' still work). `:host`
 * rules are !important because, for important declarations, the shadow tree beats the page.
 */
export const WIDGET_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: fixed !important;
  z-index: 2147483000 !important;
  inset: auto !important;
  width: 0 !important;
  height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  opacity: 1 !important;
  visibility: visible !important;
  transform: none !important;
  filter: none !important;
  contain: none !important;
}
* , *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
.root {
  --rs-accent: #2563eb;
  --rs-on-accent: #ffffff;
  --rs-bg: #ffffff;
  --rs-fg: #111827;
  --rs-muted: #4b5563;
  --rs-border: #d1d5db;
  --rs-soft: #f3f4f6;
  --rs-chip-bg: #1f2937;
  --rs-chip-fg: #ffffff;
  --rs-danger: #b91c1c;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif;
  font-size: 15px;
  line-height: 1.45;
  color: var(--rs-fg);
  text-align: left;
  letter-spacing: normal;
  word-spacing: normal;
  text-transform: none;
  font-style: normal;
  font-weight: 400;
}
@media (prefers-color-scheme: dark) {
  .root { --rs-bg: #111827; --rs-fg: #f9fafb; --rs-muted: #d1d5db; --rs-border: #374151; --rs-soft: #1f2937; --rs-chip-bg: #e5e7eb; --rs-chip-fg: #111827; --rs-danger: #fca5a5; }
}
button, textarea, input { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus-visible { outline: 3px solid var(--rs-accent); outline-offset: 2px; }
.launcher {
  position: fixed; bottom: 20px; right: 20px;
  width: 56px; height: 56px; border-radius: 50%;
  border: 0; background: var(--rs-accent); color: var(--rs-on-accent);
  display: grid; place-items: center;
  box-shadow: 0 6px 20px rgba(0,0,0,.25);
  transition: transform .15s ease;
}
.launcher:hover { transform: scale(1.05); }
.launcher:focus-visible { outline-color: var(--rs-fg); outline-offset: 3px; }
.left .launcher { right: auto; left: 20px; }
.launcher svg { width: 26px; height: 26px; fill: currentColor; }
.badge {
  position: absolute; top: 4px; right: 4px; width: 12px; height: 12px; border-radius: 50%;
  background: #dc2626; border: 2px solid var(--rs-on-accent);
}
.panel {
  position: fixed; bottom: 88px; right: 20px;
  width: 370px; max-width: calc(100vw - 32px);
  height: 560px; max-height: calc(100vh - 110px);
  background: var(--rs-bg); color: var(--rs-fg);
  border: 1px solid var(--rs-border); border-radius: 14px;
  box-shadow: 0 12px 40px rgba(0,0,0,.25);
  display: flex; flex-direction: column; overflow: hidden;
  transition: opacity .15s ease, transform .15s ease;
}
.left .panel { right: auto; left: 20px; }
@media (max-width: 479px) {
  .panel { inset: 0; width: 100%; max-width: none; height: 100%; max-height: none; border-radius: 0; border: 0; }
  /* Full screen: the panel's own close button replaces the launcher (it would cover Send). */
  .launcher[aria-expanded="true"] { display: none; }
}
.header {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 8px 8px 16px;
  background: var(--rs-accent); color: var(--rs-on-accent);
}
.head-text { flex: 1; min-width: 0; }
.title { margin: 0; font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
.subtitle { margin: 2px 0 0; font-size: 13px; line-height: 1.3; overflow-wrap: anywhere; }
.talk {
  min-height: 44px; padding: 6px 12px; border-radius: 10px; flex: none;
  border: 1px solid currentColor; background: transparent; color: inherit;
  font-size: 13px; font-weight: 600;
}
.talk:hover { background: rgba(127,127,127,.2); }
.talk:focus-visible { outline-color: var(--rs-on-accent); }
.talk:disabled { cursor: default; }
.icon-btn {
  width: 44px; height: 44px; flex: none; border-radius: 8px; border: 0;
  background: transparent; color: inherit; display: grid; place-items: center;
}
.icon-btn:hover { background: rgba(127,127,127,.2); }
.icon-btn:focus-visible { outline-color: var(--rs-on-accent); outline-offset: -3px; }
.icon-btn svg { width: 18px; height: 18px; fill: currentColor; }
.body { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.body.chat { padding: 0; gap: 0; }
.greeting { margin: 0; color: var(--rs-fg); white-space: pre-line; }
.label { font-weight: 600; }
textarea {
  width: 100%; min-height: 72px; max-height: 160px; resize: vertical;
  padding: 10px 12px; border: 1px solid var(--rs-border); border-radius: 10px;
  background: var(--rs-bg);
}
.composer textarea { min-height: 44px; }
.primary {
  align-self: flex-end; border: 0; border-radius: 10px; padding: 9px 18px;
  background: var(--rs-accent); color: var(--rs-on-accent); font-weight: 600;
}
.primary:disabled { opacity: .6; cursor: default; }
.suggestions { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.suggestion {
  width: 100%; text-align: left; padding: 10px 12px; border-radius: 10px;
  border: 1px solid var(--rs-border); background: var(--rs-soft);
}
.suggestion strong { display: block; }
.suggestion span { color: var(--rs-muted); font-size: 13px; }
.link-btn { align-self: flex-start; border: 0; background: none; color: var(--rs-accent); padding: 4px 0; font-weight: 600; text-decoration: underline; }
.article h3 { margin: 0 0 8px; font-size: 17px; }
.md p, .md ul, .md ol, .md pre { margin: 0 0 8px; }
.md h3, .md h4 { margin: 8px 0 4px; font-size: 15px; }
.md a { color: inherit; text-decoration: underline; }
.md pre { white-space: pre-wrap; background: rgba(127,127,127,.15); padding: 8px; border-radius: 6px; }
.md code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
.log { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 8px; }
.msg { max-width: 85%; padding: 8px 12px; border-radius: 12px; overflow-wrap: anywhere; }
.msg.visitor { align-self: flex-end; background: var(--rs-accent); color: var(--rs-on-accent); border-bottom-right-radius: 4px; }
.msg.agent { align-self: flex-start; background: var(--rs-soft); color: var(--rs-fg); border-bottom-left-radius: 4px; }
.msg .md > :last-child { margin-bottom: 0; }
.msg time { display: block; font-size: 12px; margin-top: 2px; }
.msg.ai { align-self: flex-start; background: var(--rs-soft); color: var(--rs-fg); border-bottom-left-radius: 4px; }
.ai-head { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: var(--rs-muted); margin-bottom: 4px; }
.chip {
  display: inline-block; padding: 1px 6px; border-radius: 6px; font-size: 11px; font-weight: 700;
  letter-spacing: .02em; background: var(--rs-chip-bg); color: var(--rs-chip-fg);
}
.ai-notice { margin: 0; font-size: 13px; color: var(--rs-muted); display: flex; gap: 8px; align-items: baseline; }
.ai-notice .chip { flex: none; }
.sources { margin-top: 8px; }
.sources-label { margin: 0 0 4px; font-size: 13px; font-weight: 600; }
.sources ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.source {
  width: 100%; min-height: 44px; text-align: left; padding: 8px 12px; border-radius: 8px;
  border: 1px solid var(--rs-border); background: var(--rs-bg); color: var(--rs-fg); text-decoration: underline;
}
.secondary {
  min-height: 44px; padding: 8px 14px; border-radius: 10px; font-weight: 600;
  border: 1px solid var(--rs-border); background: var(--rs-bg); color: var(--rs-fg);
}
.secondary:hover { background: var(--rs-soft); }
.secondary:disabled { opacity: .6; cursor: default; }
.feedback { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--rs-border); }
.feedback p { margin: 0 0 6px; font-size: 13px; }
.feedback-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.err { margin: 4px 0 0; font-size: 13px; color: var(--rs-danger); }
.err:empty { display: none; }
.action-status { margin: 0; padding: 6px 16px; }
.sys {
  align-self: stretch; margin: 4px 8px; text-align: center; font-size: 13px; color: var(--rs-muted);
  overflow-wrap: anywhere;
}
.sys:focus { outline: none; }
.sys:focus-visible { outline: 3px solid var(--rs-accent); outline-offset: 2px; }
.notice {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 8px 16px; font-size: 13px; color: var(--rs-fg); border-top: 1px solid var(--rs-border);
}
.follow-up { padding: 10px 16px; border-top: 1px solid var(--rs-border); font-size: 14px; }
.follow-up form { display: flex; flex-direction: column; gap: 4px; }
.follow-up .fu-title, .follow-up .saved { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
.follow-up .saved:focus { outline: none; }
.follow-up label { font-size: 13px; }
.fu-row { display: flex; gap: 8px; }
.fu-row input {
  flex: 1; min-width: 0; min-height: 44px; padding: 8px 12px;
  border: 1px solid var(--rs-border); border-radius: 10px; background: var(--rs-bg);
}
.fu-row input[aria-invalid="true"] { border-color: var(--rs-danger); }
.follow-up .hint { margin: 0; font-size: 12px; color: var(--rs-muted); }
.sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.typing { min-height: 20px; padding: 0 16px; font-size: 13px; color: var(--rs-muted); }
.status { padding: 0 16px; font-size: 13px; color: var(--rs-muted); min-height: 0; }
.status:not(:empty) { padding: 6px 16px; }
.composer { display: flex; gap: 8px; align-items: flex-end; padding: 12px; border-top: 1px solid var(--rs-border); }
.composer .primary { align-self: auto; }
.composer .attach { align-self: center; flex: none; color: var(--rs-muted); }
.composer .attach:focus-visible { outline-color: var(--rs-accent); outline-offset: 2px; }
.composer .attach:disabled { opacity: .5; cursor: default; }
/* Files (ADR-0023): cards on the page background, readable inside any bubble colour. */
.msg .files { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.msg.files-only { background: transparent; color: var(--rs-muted); padding: 0; }
.msg.files-only .files { margin: 0; }
.msg.files-only time { text-align: right; }
.msg.agent.files-only time { text-align: left; }
.file-card, .file-chip, .staged {
  background: var(--rs-bg); color: var(--rs-fg); border: 1px solid var(--rs-border); border-radius: 10px;
}
.file-card { width: max-content; max-width: 100%; overflow: hidden; }
.thumb {
  display: block; padding: 0; border: 0; background: var(--rs-soft); width: 100%; min-width: 120px; min-height: 72px;
}
.thumb img { display: block; max-width: min(240px, 100%); max-height: 180px; width: auto; height: auto; margin: 0 auto; }
.thumb:disabled { cursor: default; }
.thumb:focus-visible { outline: 3px solid var(--rs-accent); outline-offset: -3px; }
.file-card.loading .thumb img { visibility: hidden; }
.file-card.loading .thumb { animation: rs-pulse 1.2s ease-in-out infinite; }
@keyframes rs-pulse { 50% { opacity: .55; } }
.file-meta { display: flex; align-items: center; gap: 4px; padding: 2px 2px 2px 10px; border-top: 1px solid var(--rs-border); }
.file-chip { display: flex; align-items: center; gap: 8px; padding: 4px 4px 4px 8px; min-width: 0; }
.file-chip.missing { padding-right: 10px; }
.file-glyph { flex: none; width: 36px; height: 36px; border-radius: 8px; display: grid; place-items: center; background: var(--rs-soft); color: var(--rs-muted); }
.file-glyph svg { width: 20px; height: 20px; fill: currentColor; }
.file-text { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.3; }
.file-name { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.file-size, .file-note { font-size: 12px; color: var(--rs-muted); }
.file-note { flex: none; }
.file-dl { color: var(--rs-muted); }
.file-dl:hover { color: var(--rs-fg); }
.file-dl:focus-visible, .staged .icon-btn:focus-visible, .viewer .icon-btn:focus-visible { outline-color: var(--rs-accent); outline-offset: -3px; }
.file-dl:disabled { opacity: .5; cursor: default; }
.staged { display: flex; align-items: center; gap: 8px; margin: 0 12px 0; padding: 4px 4px 4px 6px; }
.staged-thumb { flex: none; width: 48px; height: 48px; object-fit: cover; border-radius: 6px; background: var(--rs-soft); }
.staged .icon-btn { color: var(--rs-muted); }
.viewer {
  position: absolute; inset: 0; z-index: 1; display: flex; flex-direction: column;
  background: var(--rs-bg); color: var(--rs-fg);
}
.viewer-head { display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 16px; border-bottom: 1px solid var(--rs-border); }
.viewer-title { flex: 1; min-width: 0; }
.viewer-title h3 { margin: 0; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.viewer-title p { margin: 0; font-size: 12px; color: var(--rs-muted); }
.viewer-stage { flex: 1; min-height: 0; display: grid; place-items: center; padding: 12px; background: var(--rs-soft); overflow: auto; }
.viewer-stage img { max-width: 100%; max-height: 100%; object-fit: contain; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
`;
