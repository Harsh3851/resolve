import { initialsOf } from './avatar.component';

describe('initialsOf', () => {
  it('uses the first and last words', () => {
    expect(initialsOf('Avery Owner')).toBe('AO');
    expect(initialsOf('meera')).toBe('M');
    expect(initialsOf('   ')).toBe('?');
  });

  it('never turns punctuation or an address into an initial', () => {
    expect(initialsOf('Priya Kumar <priya@example.com>')).toBe('PK');
    expect(initialsOf('Kiran (unverified visitor)')).toBe('K');
    expect(initialsOf('"Rahul Buyer"')).toBe('RB');
    expect(initialsOf('— Ops team —')).toBe('OT');
    expect(initialsOf('<support@example.com>')).toBe('?');
  });
});
