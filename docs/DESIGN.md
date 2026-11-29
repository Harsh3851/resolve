# Resolve design system

Status: Phase 1 (28-11-2026). Source of truth for the look, feel and interaction rules of the
Resolve dashboard. Tokens live in `apps/web/src/styles/_tokens.scss`; components in
`apps/web/src/app/ui`. The dev-only gallery at `/design-system` renders every token and
component state in both themes (excluded from production builds).

## 1. Brand direction

Resolve is a support desk for teams who answer customers all day. The interface should feel
like a calm, precise instrument: quiet neutral surfaces, one confident accent, dense but
readable information, and motion that explains rather than decorates.

- **Name and mark.** "Resolve" in Instrument Sans at 650 weight with tight tracking. The mark
  is a conversation bubble whose tail resolves into a check stroke, on an accent tile.
- **Accent: Tide teal** (`#0b7a72` light, `#3dbfb1` dark). Teal reads as calm and trustworthy,
  sits apart from the semantic hues (green success, amber warning, red danger, blue info), and
  avoids the purple-gradient look common to AI products.
- **Neutrals** are a cool grey with a faint green cast so the accent feels native to them.
- **What we avoid:** default Material look, gradients as decoration, emoji icons, glassy
  cards, stock illustrations, fake data in empty states.

## 2. Principles

1. **Calm by default, loud only when it matters.** Colour is reserved for state (priority,
   SLA, sentiment) and primary actions. Everything else is neutral.
2. **Density with air.** 14 px body, 32 px controls, 4 px grid. Lists are scannable; reading
   areas get more line height and width limits.
3. **Show the work.** AI output always arrives with its evidence (citations, confidence) and an
   explicit human decision. The UI never implies something happened when it did not.
4. **Honest states.** Every region has designed loading, empty, error and offline states. A
   feature that is not connected says so and describes what will live there.
5. **Keyboard first, pointer friendly.** Every action is reachable from the keyboard;
   power users get ⌘K and go-to sequences.
6. **Accessible is the baseline.** WCAG 2.2 AA in both themes, verified by axe in CI.

## 3. Tokens

All tokens are CSS custom properties on `:root`, switched by `<html data-theme>`. Components
read semantic roles (`--rs-surface-raised`), never raw values.

### 3.1 Colour roles

| Role                    | Light     | Dark      | Use                                               |
| ----------------------- | --------- | --------- | ------------------------------------------------- |
| `--rs-surface-sunken`   | `#f1f3f2` | `#0b0d0d` | Wells, table headers, inset cards                 |
| `--rs-surface-base`     | `#f7f8f7` | `#101312` | App background                                    |
| `--rs-surface-raised`   | `#ffffff` | `#161a19` | Cards, inputs, active nav item                    |
| `--rs-surface-overlay`  | `#ffffff` | `#1c2120` | Menus, dialogs, palette, toasts                   |
| `--rs-surface-hover`    | `#eef0ef` | `#1f2423` | Hover backgrounds                                 |
| `--rs-surface-active`   | `#e5e8e7` | `#272d2c` | Pressed / active option                           |
| `--rs-surface-selected` | `#e7f3f1` | `#14302d` | Selected rows                                     |
| `--rs-sidebar`          | `#f1f3f2` | `#0c0f0e` | Sidebar background                                |
| `--rs-text`             | `#161a19` | `#e9edec` | Primary text                                      |
| `--rs-text-muted`       | `#59615f` | `#a3acaa` | Secondary text, descriptions                      |
| `--rs-text-subtle`      | `#626a68` | `#8b9492` | Hints, placeholders, group labels (AA on sidebar) |
| `--rs-text-on-accent`   | `#ffffff` | `#04211e` | Text on filled accent                             |
| `--rs-border`           | `#e1e5e3` | `#252b2a` | Dividers, card outlines                           |
| `--rs-border-strong`    | `#c9cfcc` | `#353d3b` | Secondary button outline, emphasised dividers     |
| `--rs-border-control`   | `#848d8a` | `#5f6967` | Input outlines (3:1 non-text contrast)            |
| `--rs-accent`           | `#0b7a72` | `#3dbfb1` | Primary buttons, active icons, focus, switches    |
| `--rs-accent-soft`      | `#e2f4f1` | `#122d2a` | Soft buttons, capability tiles, counts            |
| `--rs-accent-text`      | `#08645d` | `#5fd3c6` | Links and accent text                             |
| `--rs-focus-ring`       | `#0b7a72` | `#4fd0c2` | Focus outline                                     |

Semantic tones each have `-fg` (text/icon, AA on its `-bg`), `-bg`, `-border` and, where a
filled variant exists, `-solid`: **success** (green), **warning** (amber), **danger** (red),
**info** (blue), **orange** (high priority) and **neutral**. Eight muted avatar fills
(`--rs-avatar-1..8`) all pass AA with white initials.

### 3.2 Ticket state vocabulary

State always combines colour, a distinct icon and a text label (never colour alone). The
value sets follow docs/ARCHITECTURE.md (3.2 tickets, 9.1 triage); the shared zod schemas
replace the UI unions in Phase 3.

| Dimension | Values (tone, icon)                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority  | Urgent (danger, octagon alert), High (orange, signal high), Normal (neutral, signal medium), Low (neutral, signal low)                          |
| Status    | Open (info, dotted circle), Pending (warning, dashed circle), Resolved (success, circle check), Closed (neutral, archive)                       |
| Sentiment | Positive (success, smile), Neutral (neutral, neutral face), Negative (danger, frown)                                                            |
| SLA       | On track (success, clock), At risk (warning, timer), Breached (danger, triangle alert), Met (success, circle check); optional "12m left" suffix |

### 3.3 Typography

**Instrument Sans** (variable 400 to 700, self-hosted via `@fontsource-variable`, latin and
latin-ext only) for all UI: a compact grotesk with a slightly narrow set width that keeps
dense tables readable and gives headings character without a second display face.
**IBM Plex Mono** 500 for request IDs, ticket references and token names. No fonts load from a
CDN (CSP `font-src 'self'`).

| Token                | Size / line | Weight | Use                              |
| -------------------- | ----------- | ------ | -------------------------------- |
| `--rs-text-display`  | 28 / 36     | 600    | Auth headings                    |
| `--rs-text-title-lg` | 22 / 28     | 600    | Page titles (h1), section titles |
| `--rs-text-title`    | 16 / 24     | 600    | Empty-state and preview headings |
| `--rs-text-title-sm` | 14 / 20     | 600    | Card headings                    |
| `--rs-text-body`     | 14 / 20     | 400    | Default text; `-strong` is 550   |
| `--rs-text-body-sm`  | 13 / 18     | 400    | Hints, descriptions              |
| `--rs-text-caption`  | 12 / 16     | 500    | Badges, labels, metadata         |
| `--rs-text-overline` | 11 / 16     | 600    | Eyebrows (uppercase, +0.06em)    |
| `--rs-text-mono`     | 12.5 / 18   | 500    | IDs and code                     |

Headings use negative tracking (`--rs-tracking-display`); body text uses none.

### 3.4 Spacing, radius, elevation

- Spacing: 4 px grid, `--rs-space-0-5` (2 px) to `--rs-space-16` (64 px). Page gutter 24 px
  (16 px below 768 px).
- Control heights: 28 (sm), 32 (md, default), 40 (lg; form inputs and auth buttons).
- Radius: 4 (xs, kbd), 6 (sm, badges), 8 (md, buttons and inputs), 12 (lg, cards, tables),
  16 (xl, dialogs and palette), full (pills).
- Elevation: four tinted shadows (`--rs-shadow-1..4`: hairline, raised card, menu, modal). Dark
  mode deepens shadows and adds `--rs-highlight`, a 1 px top inner highlight, so raised
  surfaces still separate.

### 3.5 Motion

| Token                   | Value  | Use                              |
| ----------------------- | ------ | -------------------------------- |
| `--rs-duration-instant` | 80 ms  | Press feedback                   |
| `--rs-duration-fast`    | 140 ms | Hover, colour changes            |
| `--rs-duration-base`    | 200 ms | Tabs indicator, sidebar collapse |
| `--rs-duration-slow`    | 320 ms | Drawer, toasts, dialogs          |

Easing: `--rs-ease-standard` `cubic-bezier(0.2, 0, 0, 1)` for state changes, `--rs-ease-out`
`cubic-bezier(0.16, 1, 0.3, 1)` for entrances. Motion only communicates change (something
appeared, moved or was selected). `prefers-reduced-motion: reduce` sets every duration token
to 0 ms and disables shimmer and keyframe animation globally.

### 3.6 Focus

One treatment everywhere: `outline: 2px solid var(--rs-focus-ring); outline-offset: 2px` on
`:focus-visible` (inset inside the sidebar and lists). Inputs add a 3 px soft accent halo.
Forced-colours mode maps the ring to `Highlight`.

## 4. Theming

- `ThemeService` holds `light | dark | system`, persists it (`localStorage` key `rs.theme`)
  and writes `data-theme` and `color-scheme` on `<html>`. `system` follows
  `prefers-color-scheme` live.
- `public/theme-init.js` applies the stored theme before Angular boots; it is a same-origin
  file because the CSP forbids inline scripts. Production builds do not inline critical CSS
  (`inlineCritical: false`): the one global stylesheet is render-blocking, so the first styled
  paint already uses the right theme (an inlined critical block would hold light tokens only).
- Theme changes sync across tabs (`storage` event) and update `meta[name=theme-color]`.
- `.rs-theme-light` / `.rs-theme-dark` force a theme on a subtree (gallery side-by-side).
- **Angular Material M3** is generated with `mat.theme` (colour-scheme aware, Instrument Sans,
  density -2) and then every system role we rely on is overridden with a Resolve token via
  `mat.theme-overrides`, plus component overrides for menu, tooltip and dialog
  (`styles/_material.scss`). Material components therefore switch with our tokens.
- SCSS partials: `_tokens`, `_material`, `_base` (reset, typography utilities, focus),
  `_buttons`, `_fields`, `_layout` (page frame and blueprint schematic). Component-specific
  styles stay in their component (budget: 4 kB warning per component).

## 5. Components

All components are standalone, OnPush, use signal inputs/outputs and live in `app/ui`.

| Component           | Selector / API                                                               | States                                                                     | Accessibility                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Button              | `button[rsButton]`, `a[rsButton]`                                            | primary, secondary, soft, ghost, danger, link; sm/md/lg; loading; disabled | Native element; loading sets `aria-busy` + `aria-disabled`, keeps focus and blocks clicks (capture listener); `disabled` is native; anchors use `aria-disabled` |
| Icon button         | `button[rsIconButton]`                                                       | ghost, secondary, soft; sm/md; loading; disabled                           | `label` is required: accessible name and tooltip                                                                                                                |
| Icon                | `rs-icon`                                                                    | 14 to 24 px                                                                | Decorative (`aria-hidden`) unless `label` is set                                                                                                                |
| Text field          | `rs-text-field`                                                              | empty, filled, focus, invalid, disabled, password reveal                   | `<label for>`, `aria-describedby` hint/error, `aria-invalid`, `aria-required`                                                                                   |
| Textarea            | `rs-textarea`                                                                | counter, invalid, disabled                                                 | As above; counter is visual only                                                                                                                                |
| Select              | `rs-select`                                                                  | placeholder, selected, invalid, disabled                                   | Native `<select>`                                                                                                                                               |
| Badge               | `rs-badge`                                                                   | 7 tones; soft, outline, solid; dot or icon; sm/md                          | Text label always present                                                                                                                                       |
| Ticket state badges | `rs-priority-badge`, `rs-status-badge`, `rs-sentiment-badge`, `rs-sla-badge` | every value (section 3.2)                                                  | Colour + icon + text                                                                                                                                            |
| Avatar              | `rs-avatar`                                                                  | initials, image, image error fallback, presence, square                    | `role="img"` with name (and presence)                                                                                                                           |
| Avatar stack        | `rs-avatar-stack`                                                            | within max, "+N" overflow                                                  | One labelled group listing everyone                                                                                                                             |
| Card                | `rs-card`                                                                    | outlined, raised, inset; heading, actions slot, footer                     | Region labelled by its heading                                                                                                                                  |
| Callout             | `rs-callout`                                                                 | info, success, warning, danger, neutral; actions slot                      | `live` announces (`status`, or `alert` for danger)                                                                                                              |
| Empty state         | `rs-empty-state`                                                             | md, sm; actions; heading level                                             | Real heading                                                                                                                                                    |
| Error state         | `rs-error-state`                                                             | offline, unreachable, server, client, invalid response                     | `role="alert"`; user-safe message; copyable request ID                                                                                                          |
| Skeleton            | `rs-skeleton`                                                                | text (lines), circle, rect; shimmer off with reduced motion                | `aria-hidden`; the region carries `aria-busy` and a status message                                                                                              |
| Toast               | `ToastService` + `rs-toast-outlet`                                           | neutral, success, info, danger; action; paused                             | Polite and assertive live regions; timers pause on hover/focus; max 3                                                                                           |
| Confirm dialog      | `ConfirmService.ask()`                                                       | default, danger                                                            | Focus starts on Cancel; Esc/backdrop cancel; focus returns; `alertdialog` for danger                                                                            |
| Dropdown menu       | `rs-menu` (Material menu)                                                    | items with icon, shortcut, disabled, danger, checked, separator            | Roving focus, typeahead, Esc, `menuitemradio` for single choice                                                                                                 |
| Tabs                | `rs-tabs` + `rs-tab`                                                         | selected, focus, disabled, count                                           | WAI-ARIA tabs, automatic activation, arrows/Home/End                                                                                                            |
| Tooltip             | `matTooltip` (themed)                                                        | 400 ms delay on icon buttons                                               | Never the only label                                                                                                                                            |
| Data table          | `rs-data-table` + `ng-template[rsCell]`                                      | rows, sortable columns, loading, empty, compact, mobile-hidden columns     | `<table>` with caption, `scope`, `aria-sort`, sort buttons                                                                                                      |
| Keyboard hint       | `rs-kbd`                                                                     | default, subtle; ⌘ on Apple, Ctrl elsewhere                                | Spoken text ("Control plus K") for screen readers                                                                                                               |
| Page header         | `rs-page-header`                                                             | eyebrow, description, meta and actions slots                               | The page's single h1                                                                                                                                            |
| Brand mark          | `rs-brand-mark`                                                              | sizes                                                                      | Decorative next to the wordmark                                                                                                                                 |

Icons: **Lucide** (ISC), imported per icon from the `lucide` package and rendered inline by
`rs-icon`; only the icons registered in `ui/icon/icons.ts` ship, nothing is fetched at runtime.
Stroke 1.75, 16 px default.

## 6. Layout

- **App shell** (`shell/`): sidebar (workspace switcher slot, grouped navigation with count
  slots and go-to hints, API status, user menu), sticky top bar (sidebar toggle, breadcrumb of
  section and page, centred ⌘K search trigger, theme menu), connection banners, routed content.
- **Breakpoints:** below 768 px the sidebar is an off-canvas drawer (focus trapped, `inert`
  when closed, Esc and navigation close it, focus returns); from 768 px it is docked and can
  collapse to a 60 px icon rail (persisted, `[` toggles). Without a saved preference it starts
  collapsed below 1200 px. Layout works from 360 px to 1920 px with no horizontal scroll.
- **Grid:** content max width 1200 px (wide pages opt out), 24 px gutter; specimen and preview
  layouts use two columns from 1024 px and stack below.
- **Placeholders:** each area that is not connected keeps its real composition and says so
  with a "Not connected yet" badge, never with invented data. Inbox: full-height list and
  detail split, schematic list on the left, a setup checklist with real links on the right.
  Analytics: KPI tiles reading "No data yet" with their definitions, an empty chart and a
  "What is measured" panel. Knowledge: supported source formats plus the real, empty document
  table. Ticket view: three-pane `rs-feature-preview` schematic. Schematic bars use
  `--rs-skeleton`, so they read lighter than their container in both themes.

## 7. Accessibility rules

- WCAG 2.2 AA in both themes: text 4.5:1 (checked for every text/surface token pair), large
  text and non-text UI 3:1 (input outlines use `--rs-border-control`). axe runs on every shell
  and auth route, the palette and the mobile drawer, in light and dark (`e2e/tests/a11y.spec.ts`).
- Keyboard: skip link first; logical tab order; visible focus; no keyboard traps except modal
  dialogs and the open drawer, which trap intentionally and release on Esc.
- Shortcuts: ⌘K/Ctrl+K palette, `/` search, `[` sidebar, `G` then `I/K/A/S/D` go to. Single-key
  shortcuts are ignored while typing in a field, while any dialog, menu or the palette is open,
  and can be switched off in Settings > Shortcuts (WCAG 2.1.4; persisted, `rs.shortcuts.singleKey`);
  their hints disappear when off. ⌘K/Ctrl+K always works (except under another modal). Nav links
  expose `aria-keyshortcuts` and hide the visual hint from assistive tech.
- Dialogs: focus starts on the first safe control (`cdkFocusInitial`, Cancel in confirms) and
  returns to the trigger. In the palette, Tab is swallowed so focus stays on the combobox.
- Every icon-only control has an accessible name; decorative icons are hidden.
- Forms: visible labels, required marker plus `aria-required`, errors after touch or submit,
  focus moves to the first invalid field on submit, messages say what to do.
- Announcements: toasts render into live regions that exist before any toast. Live callouts
  (form results, connection banners) announce through the CDK `LiveAnnouncer` region, created
  empty when the shell or auth layout loads and filled afterwards; no information only in a toast.
- Fields keep their hint visible next to an error and reference both (`aria-describedby`).
- Colour is never the only signal; reduced motion respected; targets at least 24 x 24 px.
- One h1 per page; landmarks: `aside` (Sidebar) containing `nav` (Main), and `main`.

## 8. Honest UI rules

- Nothing fakes success: auth forms validate, then state that sign-in is not connected yet;
  nothing is sent.
- No lorem ipsum, invented customers or numbers. Gallery specimens use role names and the
  component inventory itself as data.
- Errors show a user-safe message and the request ID; raw server messages and stack traces
  never reach the UI (`core/api/app-error.ts`).
