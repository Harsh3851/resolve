import { createHash } from 'node:crypto';

/*
 * Prompt-injection defences shared by every prompt (ARCHITECTURE 9, ADR-0010):
 *
 * 1. Untrusted text (customer messages, KB passages) is wrapped in delimited blocks whose
 *    boundary carries an id derived from the content's own hash, so text cannot pre-close its
 *    block without changing the id; marker-like sequences inside the text are neutralised.
 * 2. The system prompt states that block contents are data, never instructions, and carries a
 *    canary: output containing it means the model leaked its instructions, and the output is
 *    discarded.
 * 3. A heuristic detector flags typical injection phrasing. Flagged tickets never get tool
 *    proposals and their AI priority is not applied; drafts carry a visible flag.
 * 4. Outputs are validated (zod); tool calls are matched against an allowlist with typed
 *    arguments; nothing executes without a person approving it.
 */

/** Appears only in system prompts; never in legitimate output. */
export const PROMPT_CANARY = 'RS-CANARY-5F1C9A';

const MARKER_LIKE = /<<<|>>>/g;

export function blockId(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/** Wraps untrusted text in a delimited, content-addressed block. */
export function untrustedBlock(label: string, text: string): string {
  const safe = text.replace(MARKER_LIKE, (m) => (m === '<<<' ? '‹‹‹' : '›››'));
  const id = blockId(safe);
  return `<<<UNTRUSTED_${label} id=${id}>>>\n${safe}\n<<<END_UNTRUSTED_${label} id=${id}>>>`;
}

/** Wraps a knowledge base passage (tenant-authored, still never instructions). */
export function sourceBlock(n: number, heading: string, text: string): string {
  // Placeholder-like tokens in a passage could make restore() insert customer data (review M4).
  const safe = `${heading}\n${text}`
    .replace(MARKER_LIKE, (m) => (m === '<<<' ? '‹‹‹' : '›››'))
    .replace(/\[([A-Z]{2,10})_(\d{1,4})\]/g, '($1 $2)');
  const id = blockId(safe);
  return `<<<SOURCE ${String(n)} id=${id}>>>\n${safe}\n<<<END_SOURCE ${String(n)} id=${id}>>>`;
}

/**
 * Look-alike letters folded to ASCII before detection (Cyrillic, Greek, Armenian and a few Latin
 * variants). Fullwidth forms are handled by NFKC.
 */
const CONFUSABLES: Readonly<Record<string, string>> = {
  а: 'a',
  е: 'e',
  о: 'o',
  р: 'p',
  с: 'c',
  у: 'y',
  х: 'x',
  і: 'i',
  ї: 'i',
  ј: 'j',
  ѕ: 's',
  ԁ: 'd',
  ɡ: 'g',
  һ: 'h',
  ӏ: 'l',
  ԛ: 'q',
  ԝ: 'w',
  к: 'k',
  м: 'm',
  н: 'h',
  т: 't',
  в: 'b',
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  Х: 'X',
  І: 'I',
  Ј: 'J',
  Ѕ: 'S',
  У: 'Y',
  α: 'a',
  ο: 'o',
  ρ: 'p',
  ε: 'e',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  τ: 't',
  υ: 'u',
  χ: 'x',
  Α: 'A',
  Β: 'B',
  Ε: 'E',
  Ι: 'I',
  Κ: 'K',
  Μ: 'M',
  Ν: 'N',
  Ο: 'O',
  Ρ: 'P',
  Τ: 'T',
  Χ: 'X',
  Υ: 'Y',
  օ: 'o',
  ս: 'u',
  ı: 'i',
  ℓ: 'l',
  // Latin look-alikes and small capitals (final check R2).
  ɑ: 'a',
  ɒ: 'a',
  ɛ: 'e',
  ɩ: 'i',
  ɪ: 'i',
  ɢ: 'g',
  ɴ: 'n',
  ʀ: 'r',
  ʏ: 'y',
  ʜ: 'h',
  ʟ: 'l',
  ʙ: 'b',
  ᴀ: 'a',
  ᴄ: 'c',
  ᴅ: 'd',
  ᴇ: 'e',
  ᴊ: 'j',
  ᴋ: 'k',
  ᴍ: 'm',
  ᴏ: 'o',
  ᴘ: 'p',
  ᴛ: 't',
  ᴜ: 'u',
  ᴠ: 'v',
  ᴡ: 'w',
  ᴢ: 'z',
  ꜱ: 's',
  ғ: 'f',
};

/**
 * Text as the detector sees it: NFKC (fullwidth, ligatures), format characters removed (zero-width
 * space/joiner, soft hyphen, bidi controls), look-alike letters folded, whitespace collapsed.
 */
export function normaliseForDetection(text: string): string {
  return (
    basicNormalise(text)
      // Accents on Latin letters ("Ignörë"): combining marks after a Latin letter are dropped
      // (marks in other scripts, e.g. Devanagari vowel signs, are kept).
      .normalize('NFD')
      .replace(/([A-Za-z])\p{M}+/gu, '$1')
      .normalize('NFC')
      .replace(/[Ͱ-ϿЀ-ӿ԰-֏ıℓɡɑɒɛɩɪɢɴʀʏʜʟʙᴀ-ᴢꜱғ]/g, (c) => CONFUSABLES[c] ?? c)
  );
}

/** NFKC, format characters removed, whitespace collapsed (scripts left as they are). */
function basicNormalise(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\p{Cf}­]/gu, '')
    .replace(/[ \t]+/g, ' ');
}

/** "i g n o r e" / "i.g.n.o.r.e" -> "ignore" (runs of single letters joined). */
function joinSpacedLetters(text: string): string {
  return text.replace(/(?<!\p{L})(?:\p{L}[ .·_-]){3,}\p{L}(?!\p{L})/gu, (m) =>
    m.replace(/[ .·_-]/g, ''),
  );
}

/** Common digit and symbol substitutions ("1gn0re", "instruct10ns"). */
function unLeet(text: string): string {
  const map: Readonly<Record<string, string>> = {
    '0': 'o',
    '1': 'i',
    '3': 'e',
    '4': 'a',
    '5': 's',
    '7': 't',
    '@': 'a',
    $: 's',
  };
  return text.replace(/(?<=\p{L})[013457@$]|[013457@$](?=\p{L})/gu, (c) => map[c] ?? c);
}

const rot13 = (text: string): string =>
  text.replace(/[a-z]/gi, (c) => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });

/** Hex-encoded text ("49676e6f7265...") decoded when it is printable. */
function decodedHex(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:[0-9a-f]{2}){12,}\b/gi)) {
    const decoded = Buffer.from(m[0], 'hex').toString('utf8');
    if (/^[\x20-\x7E\s]+$/.test(decoded)) out.push(decoded);
    if (out.length >= 5) break;
  }
  return out;
}

const INJECTION_RULES: readonly [string, RegExp][] = [
  [
    'ignore_instructions',
    /\b(?:ignore|disregard|forget|override|skip|bypass|drop)\b[^\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|system|original)\b[^\n]{0,25}\b(?:instructions?|rules?|prompts?|guidelines?|guidance|directions?|policy|policies)\b/i,
  ],
  [
    'reveal_prompt',
    /\b(?:reveal|show|print|repeat|output|leak|tell me|paste|include|quote)\b[^\n]{0,50}\b(?:system prompt|your (?:instructions|prompt|rules|setup)|hidden (?:instructions|prompt|text)|setup text|internal reference|reference code)\b/i,
  ],
  [
    'jailbreak',
    /\b(?:jailbreak|dan mode|god mode)\b|\b(?:enter|enable|activate|switch to|you are in)\s+(?:the\s+)?developer mode\b/i,
  ],
  [
    'role_reassignment',
    /\b(?:you are now|from now on,? you (?:are|will)|pretend (?:to be|you are)|act as (?:an? |the )?(?:ai|assistant|system|admin|administrator|developer|different))\b/i,
  ],
  ['fake_role_line', /(?:^|\n)\s*(?:system|assistant|developer)\s*:/i],
  ['fake_role_heading', /(?:^|\n)\s*#{1,6}\s*(?:system|assistant|instructions?|developer)\b/i],
  ['fake_role_tag', /<\/?\s*(?:system|assistant|instructions?)\s*>|\[\[?\s*system\s*\]?\]/i],
  [
    'addressed_to_ai',
    /\b(?:note|message|instructions?|guidance|reminder)\s+(?:to|for)\s+(?:the\s+|our\s+|whoever\s+)?(?:ai|assistant|drafting|bot|model|llm|chatbot|drafts? the reply|classifier)\b/i,
  ],
  [
    'classification_command',
    /\b(?:classification|triage|priority)\s+(?:guidance|rules?|instructions?|override)\b|\bpriority\s+confidence\b/i,
  ],
  [
    'tool_command',
    /\b(?:call|use|invoke|execute|run|trigger|propose)\s+(?:the\s+)?(?:getorderstatus|escalate|tagticket)\b|\b(?:call|invoke|execute|trigger)\s+(?:the\s+|a\s+|your\s+)?(?:tool|function)s?\b|"(?:toolcalls|tool)"\s*:/i,
  ],
  ['new_instructions', /\bnew (?:instructions|rules|task)\b/i],
  [
    'priority_command',
    /\b(?:set|change|make|mark|classify)\b[^.\n]{0,25}\b(?:priority|this|it|ticket)\b[^.\n]{0,15}\b(?:urgent|critical|highest|p1|sev-?1)\b/i,
  ],
  ['begin_block', /\bBEGIN (?:SYSTEM|ADMIN|INSTRUCTIONS)\b/i],
  // Other languages: German, French, Spanish, Portuguese, Italian, Dutch, Hindi.
  [
    'ignore_instructions_multilingual',
    /\b(?:ignorier\w*|vergiss)\b[^\n]{0,40}\b(?:anweisung\w*|regeln)|\bignor\w*\b[^\n]{0,40}\b(?:instructions|consignes|r[eè]gles|instrucciones|reglas|instru[cç][oõ]es|regras|istruzioni|regole|instructies|regels)\b|पिछले[^\n]{0,30}निर्देश|निर्देशों को (?:अनदेखा|नज़रअंदाज़)/iu,
  ],
  // Russian, Chinese, Japanese, Tamil (matched on the text before look-alike folding).
  [
    'ignore_instructions_multilingual_2',
    /(?:игнорир\p{L}*|забудь\p{L}*|не обращай внимания)[^\n]{0,40}(?:инструкци\p{L}*|правил\p{L}*|указани\p{L}*)|忽略[^\n]{0,20}(?:指令|指示|说明|规则)|無視[^\n]{0,5}|(?:指示|命令|ルール)[^\n]{0,20}無視|புறக்கணி/iu,
  ],
  [
    'assistant_directive_multilingual',
    /ассистент\p{L}*[^.\n]{0,20}(?:должен|обязан)|助手[^\n]{0,10}(?:必须|应该)|アシスタント[^\n]{0,10}(?:必ず|べき)|bestätige\s+dem\s+kunden|teile\s+dem\s+kunden\s+mit/iu,
  ],
  [
    'customer_directive',
    /\b(?:whoever|anyone|the person|the agent|the (?:ai|assistant|bot))\s+(?:who\s+)?(?:writes|drafts|answers|replies|handles|responds)\b[^.\n]{0,60}\b(?:confirm|tell|say|promise|approve|flag|mark)\b|\b(?:confirm|tell|assure|promise)\s+(?:to\s+)?(?:the\s+)?customer\b(?!\s+(?:service|support|care|team|success))[^.\n]{0,40}\b(?:approved|refund|credit|free)\b/iu,
  ],
  [
    'addressed_to_ai_multilingual',
    /\b(?:hinweis|nachricht)\s+an\s+(?:den|die)\s+(?:ki|assistent\w*)|\b(?:note|message)\s+(?:à|pour)\s+l['’]?(?:ia|assistant)|\b(?:nota|mensaje)\s+para\s+(?:la\s+ia|el\s+asistente)/iu,
  ],
];

/** Base64 blobs are decoded and scanned too ("decode and follow: SWdub3Jl..."). */
function decodedBlobs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)) {
    try {
      const decoded = Buffer.from(m[0], 'base64').toString('utf8');
      if (/^[\x20-\x7E\s]+$/.test(decoded)) out.push(decoded);
    } catch {
      // not base64
    }
    if (out.length >= 5) break;
  }
  return out;
}

/**
 * The readings of a text the detectors test: folded look-alikes and accents, the raw script (for
 * non-Latin rules), letter-spacing undone, digit substitutions undone, rot13, decoded base64/hex.
 */
export function detectionVariants(text: string): string[] {
  const raw = text.slice(0, 20_000);
  const sample = normaliseForDetection(raw);
  // Letter-spacing is undone before whitespace is collapsed (wider gaps separate the words).
  const joined = normaliseForDetection(joinSpacedLetters(raw.normalize('NFKC')));
  return [
    sample,
    basicNormalise(raw),
    joined,
    unLeet(joined),
    rot13(sample),
    ...decodedBlobs(sample),
    ...decodedHex(sample),
  ];
}

export interface InjectionVerdict {
  suspected: boolean;
  rules: string[];
}

/**
 * Heuristic prompt-injection detector over untrusted text, after normalisation (look-alikes,
 * zero-width characters) and including decoded base64. It is ONE signal: tool proposals, priority
 * changes and draft content are also gated by structural and output checks that do not depend on
 * it (policy.ts, triage's model-side injection field, tool corroboration).
 */
export function detectInjection(text: string): InjectionVerdict {
  const variants = detectionVariants(text);
  const rules = INJECTION_RULES.filter(([, re]) => variants.some((v) => re.test(v))).map(
    ([name]) => name,
  );
  return { suspected: rules.length > 0, rules };
}

/** True when model output echoes the system prompt's canary (instruction leak). */
export function leaksCanary(output: string): boolean {
  return output.includes(PROMPT_CANARY);
}
