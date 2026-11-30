import { DRAFT_PREFIX, clearComposerDrafts } from './composer-drafts';

describe('clearComposerDrafts', () => {
  it('removes every composer draft and nothing else', () => {
    sessionStorage.setItem(`${DRAFT_PREFIX}ws1.t1.reply`, 'Dear customer');
    sessionStorage.setItem(`${DRAFT_PREFIX}ws2.t9.note`, 'internal');
    sessionStorage.setItem('rs.other', 'keep');
    clearComposerDrafts();
    expect(sessionStorage.getItem(`${DRAFT_PREFIX}ws1.t1.reply`)).toBeNull();
    expect(sessionStorage.getItem(`${DRAFT_PREFIX}ws2.t9.note`)).toBeNull();
    expect(sessionStorage.getItem('rs.other')).toBe('keep');
    sessionStorage.removeItem('rs.other');
  });
});
