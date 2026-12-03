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
.msg .files { list-style: none; margin: 4px 0 0; padding: 0; font-size: 13px; overflow-wrap: anywhere; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
`;
