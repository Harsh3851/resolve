import { SecurityContext } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DomSanitizer } from '@angular/platform-browser';
import { BLOCKED_IMAGE_CLASS, blockRemoteImages, hardenLinks } from './message-html';

describe('mail HTML rendering', () => {
  const clean = (html: string): string =>
    blockRemoteImages(TestBed.inject(DomSanitizer).sanitize(SecurityContext.HTML, html) ?? '');

  it('strips scripts, handlers and styles, then blocks every image', () => {
    const out = clean(
      '<p style="color:red" onclick="x()">Hi <b>there</b></p><script>alert(1)</script>' +
        '<img src="https://tracker.example/p.gif" alt="logo"><img src=x onerror="alert(1)">',
    );
    expect(out).toContain('<p>Hi <b>there</b></p>');
    expect(out).not.toContain('script');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('style');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('onerror');
    expect(out).toContain(`<span class="${BLOCKED_IMAGE_CLASS}">[Image: logo]</span>`);
  });

  it('keeps an encoded alt encoded (no markup injection through alt)', () => {
    const out = clean('<img alt="&quot;&gt;<script>x</script>" src="a.png">');
    expect(out).not.toContain('<script');
    expect(out).toContain(BLOCKED_IMAGE_CLASS);
  });

  it('opens links in a new tab without opener or referrer', () => {
    const root = document.createElement('div');
    const a = document.createElement('a');
    a.href = 'https://example.com';
    root.append(a);
    hardenLinks(root);
    expect(a.target).toBe('_blank');
    expect(a.rel).toBe('noopener noreferrer nofollow');
  });
});
