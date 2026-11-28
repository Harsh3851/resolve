/** The component inventory shown in the gallery's data table (mirrors docs/DESIGN.md). */
export interface InventoryEntry {
  readonly name: string;
  readonly selector: string;
  readonly category: 'Action' | 'Form' | 'Status' | 'Feedback' | 'Layout' | 'Navigation';
  readonly states: readonly string[];
}

export const COMPONENT_INVENTORY: readonly InventoryEntry[] = [
  {
    name: 'Button',
    selector: 'button[rsButton]',
    category: 'Action',
    states: ['primary', 'secondary', 'soft', 'ghost', 'danger', 'link', 'loading', 'disabled'],
  },
  {
    name: 'Icon button',
    selector: 'button[rsIconButton]',
    category: 'Action',
    states: ['ghost', 'secondary', 'soft', 'loading', 'disabled'],
  },
  {
    name: 'Dropdown menu',
    selector: 'rs-menu',
    category: 'Action',
    states: ['closed', 'open', 'item disabled', 'destructive', 'checked'],
  },
  { name: 'Keyboard hint', selector: 'rs-kbd', category: 'Action', states: ['default', 'subtle'] },
  {
    name: 'Text field',
    selector: 'rs-text-field',
    category: 'Form',
    states: ['empty', 'filled', 'focus', 'invalid', 'disabled', 'password reveal'],
  },
  {
    name: 'Textarea',
    selector: 'rs-textarea',
    category: 'Form',
    states: ['empty', 'counter', 'invalid', 'disabled'],
  },
  {
    name: 'Select',
    selector: 'rs-select',
    category: 'Form',
    states: ['placeholder', 'selected', 'invalid', 'disabled'],
  },
  {
    name: 'Badge',
    selector: 'rs-badge',
    category: 'Status',
    states: ['7 tones', 'soft', 'outline', 'solid', 'dot', 'icon'],
  },
  {
    name: 'Ticket state badges',
    selector: 'rs-priority-badge …',
    category: 'Status',
    states: ['priority', 'status', 'sentiment', 'SLA'],
  },
  {
    name: 'Avatar',
    selector: 'rs-avatar',
    category: 'Status',
    states: ['initials', 'image', 'image error', 'presence', 'square'],
  },
  {
    name: 'Avatar stack',
    selector: 'rs-avatar-stack',
    category: 'Status',
    states: ['within max', 'overflow'],
  },
  {
    name: 'Callout',
    selector: 'rs-callout',
    category: 'Feedback',
    states: ['info', 'success', 'warning', 'danger', 'live'],
  },
  {
    name: 'Toast',
    selector: 'ToastService',
    category: 'Feedback',
    states: ['neutral', 'success', 'info', 'danger', 'action', 'paused'],
  },
  {
    name: 'Confirm dialog',
    selector: 'ConfirmService',
    category: 'Feedback',
    states: ['default', 'danger'],
  },
  {
    name: 'Skeleton',
    selector: 'rs-skeleton',
    category: 'Feedback',
    states: ['text', 'circle', 'rect', 'reduced motion'],
  },
  {
    name: 'Empty state',
    selector: 'rs-empty-state',
    category: 'Feedback',
    states: ['md', 'sm', 'with actions'],
  },
  {
    name: 'Error state',
    selector: 'rs-error-state',
    category: 'Feedback',
    states: ['offline', 'unreachable', 'server', 'client', 'invalid response'],
  },
  {
    name: 'Card',
    selector: 'rs-card',
    category: 'Layout',
    states: ['outlined', 'raised', 'inset', 'with actions'],
  },
  {
    name: 'Tabs',
    selector: 'rs-tabs',
    category: 'Layout',
    states: ['selected', 'focus', 'disabled', 'count'],
  },
  {
    name: 'Data table',
    selector: 'rs-data-table',
    category: 'Layout',
    states: ['rows', 'sorted', 'loading', 'empty', 'compact'],
  },
  {
    name: 'Page header',
    selector: 'rs-page-header',
    category: 'Layout',
    states: ['title', 'eyebrow', 'actions'],
  },
  {
    name: 'Command palette',
    selector: 'CommandPaletteService',
    category: 'Navigation',
    states: ['open', 'filtered', 'empty', 'active option'],
  },
  {
    name: 'App shell',
    selector: 'rs-shell',
    category: 'Navigation',
    states: ['expanded', 'collapsed', 'mobile drawer', 'offline', 'API unreachable'],
  },
];
