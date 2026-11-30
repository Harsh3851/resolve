import { SecurityContext } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DomSanitizer } from '@angular/platform-browser';
import {
  BLOCKED_IMAGE_CLASS,
  LINK_HOST_CLASS,
  LINK_MISMATCH_CLASS,
  blockRemoteImages,
  hardenLinks,
} from './message-html';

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
  it('labels where links go and flags text that names another host', () => {
    const root = document.createElement('div');
    const honest = document.createElement('a');
    honest.href = 'https://docs.example.com/guide';
    honest.textContent = 'the guide';
    const lying = document.createElement('a');
    lying.href = 'https://evil.example/login';
    lying.textContent = 'https://www.mybank.com';
    root.append(honest, lying);
    hardenLinks(root);
    hardenLinks(root);
    expect(root.querySelectorAll(`.${LINK_HOST_CLASS}`).length).toBe(2);
    expect(honest.nextElementSibling?.textContent).toBe(' (docs.example.com)');
    expect(lying.classList).toContain(LINK_MISMATCH_CLASS);
    expect(lying.nextElementSibling?.textContent).toContain('goes to evil.example');
    expect(lying.title).toBe('Opens evil.example');
  });
});
