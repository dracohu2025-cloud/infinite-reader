// Korean (KP/KR) place-name equivalents for GeoNames lookups:
// - Initial Sound Law (두음법칙): North (ㄹ/ㄴ) <-> South/GeoNames (ㅇ/ㄴ)
// - Hangul -> McCune-Reischauer (stripped diacritics) & Revised Romanization
// - Latin RR -> MR & -ri/-ni suffix normalization
// - Cross-script equivalence detection so Hangul + Latin aliases union rather
//   than cancelling each other when GeoNames omits Hangul on PPL rows.

const HANGUL_BASE = 0xac00;
const HANGUL_END = 0xd7a3;
const HANGUL_RE = /[\uac00-\ud7a3\u1100-\u11ff]/;
const LATIN_ONLY_RE = /^[a-z]+$/;

// Initials (19): ㄱ ㄲ ㄴ ㄷ ㄸ ㄹ ㅁ ㅂ ㅃ ㅅ ㅆ ㅇ ㅈ ㅉ ㅊ ㅋ ㅌ ㅍ ㅎ
const RR_INITIAL = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'] as const;
const MR_VOICED = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'tch', 'ch', 'k', 't', 'p', 'h'] as const;
const MR_UNVOICED = ['k', 'kk', 'n', 't', 'tt', 'r', 'm', 'p', 'pp', 's', 'ss', '', 'ch', 'tch', 'ch', 'k', 't', 'p', 'h'] as const;

// Vowels (21): ㅏ ㅐ ㅑ ㅒ ㅓ ㅔ ㅕ ㅖ ㅗ ㅘ ㅙ ㅚ ㅛ ㅜ ㅝ ㅞ ㅟ ㅠ ㅡ ㅢ ㅣ
const RR_VOWEL = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'] as const;
const MR_VOWEL = ['a', 'ae', 'ya', 'yae', 'o', 'e', 'yo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'u', 'ui', 'i'] as const;

// Finals (28): '' ㄱ ㄲ ㄳ ㄴ ㄵ ㄶ ㄷ ㄹ ㄺ ㄻ ㄼ ㄽ ㄾ ㄿ ㅀ ㅁ ㅂ ㅄ ㅅ ㅆ ㅇ ㅈ ㅊ ㅋ ㅌ ㅍ ㅎ
const CODA_CLASS = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'l', 'm', 'l', 'l', 'l', 'l', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'] as const;
const LIAISON_FINAL = ['', 'g', 'kk', 'gs', 'n', 'nj', 'nh', 'd', 'r', 'lg', 'lm', 'lb', 'ls', 'lt', 'lp', 'lh', 'm', 'b', 'bs', 's', 'ss', 'ng', 'j', 'ch', 'k', 't', 'p', ''] as const;

const DUEUM_Y_I_VOWELS = new Set([2, 3, 6, 7, 12, 17, 20]); // ㅑ ㅒ ㅕ ㅖ ㅛ ㅠ ㅣ
const DUEUM_N_Y_I_VOWELS = new Set([6, 7, 12, 17, 20]); // ㅕ ㅖ ㅛ ㅠ ㅣ

export const isKoreanCountry = (country: string) => country === 'KP' || country === 'KR';
export const hasHangul = (value: string) => HANGUL_RE.test(value);

function composeHangul(l: number, v: number, t: number) {
  return String.fromCharCode(HANGUL_BASE + (l * 21 + v) * 28 + t);
}

/** Generate at most one North<->South initial-sound spelling toggle (e.g. 룡원리<->용원리, 유담리<->류담리). */
export function dueumHangulVariant(value: string): string | null {
  const nfc = value.normalize('NFC');
  if (!nfc) return null;
  const code = nfc.charCodeAt(0);
  if (code < HANGUL_BASE || code > HANGUL_END) return null;
  const idx = code - HANGUL_BASE;
  const l = Math.floor(idx / 588);
  const v = Math.floor((idx % 588) / 28);
  const t = idx % 28;
  let nextL: number | null = null;
  if (l === 5) nextL = DUEUM_Y_I_VOWELS.has(v) ? 11 : 2; // ㄹ -> ㅇ (before y/i) or ㄴ (before others)
  else if (l === 2 && DUEUM_N_Y_I_VOWELS.has(v)) nextL = 11; // ㄴ -> ㅇ (e.g. 녕변 -> 영변)
  else if (l === 11 && DUEUM_Y_I_VOWELS.has(v)) nextL = 5; // ㅇ -> ㄹ (e.g. 유담리 -> 류담리)
  if (nextL === null) return null;
  return composeHangul(nextL, v, t) + nfc.slice(1);
}

type RomanMode = 'mr' | 'rr' | 'rrLiteral';

function transliterateHangul(normalized: string, mode: RomanMode, liquidizeNr = mode === 'rr'): string {
  const parts: string[] = [];
  let prevT = 0;
  let inHangulRun = false;

  const flushTailCoda = () => {
    if (inHangulRun && prevT !== 0) parts.push(CODA_CLASS[prevT]!);
    prevT = 0;
    inHangulRun = false;
  };

  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code < HANGUL_BASE || code > HANGUL_END) {
      flushTailCoda();
      parts.push(normalized[i]!);
      continue;
    }
    const idx = code - HANGUL_BASE;
    const l = Math.floor(idx / 588);
    const v = Math.floor((idx % 588) / 28);
    const t = idx % 28;
    const coda = inHangulRun ? CODA_CLASS[prevT]! : '';

    if (inHangulRun) {
      if (l === 11) {
        // Intervocalic liaison across syllables (e.g. 하갈우리 -> hagaruri, 낙원 -> nagwon).
        parts.push(LIAISON_FINAL[prevT]!);
      } else if (l === 5) {
        if (coda === 'l') {
          parts.push('ll');
        } else if (coda === 'n') {
          parts.push(liquidizeNr ? 'll' : mode === 'mr' ? 'nn' : 'nr');
        } else if (coda === 'm' || coda === 'ng') {
          parts.push(coda + (mode === 'rrLiteral' ? 'r' : 'n'));
        } else if (coda === 'k' || coda === 'p' || coda === 't') {
          if (mode === 'rrLiteral') parts.push(coda + 'r');
          else parts.push((coda === 'k' ? 'ng' : coda === 'p' ? 'm' : 'n') + 'n');
        } else {
          parts.push('r');
        }
      } else {
        // Nasalization before ㄴ/ㅁ, plus standard coda emission.
        if ((l === 2 || l === 6) && (coda === 'k' || coda === 't' || coda === 'p')) {
          parts.push(coda === 'k' ? 'ng' : coda === 'p' ? 'm' : 'n');
        } else {
          parts.push(coda);
        }
        const voiced = coda === '' || coda === 'n' || coda === 'l' || coda === 'm' || coda === 'ng';
        parts.push(mode === 'mr' ? (voiced ? MR_VOICED[l]! : MR_UNVOICED[l]!) : RR_INITIAL[l]!);
      }
    } else {
      parts.push(mode === 'mr' ? MR_UNVOICED[l]! : RR_INITIAL[l]!);
    }

    // MR elides y-glide in 져/쪄/쳐.
    const vowel = mode === 'mr' && v === 6 && (l === 12 || l === 13 || l === 14)
      ? 'o'
      : (mode === 'mr' ? MR_VOWEL[v]! : RR_VOWEL[v]!);
    parts.push(vowel);

    prevT = t;
    inHangulRun = true;
  }

  flushTailCoda();
  return parts.join('');
}

/** Deterministic McCune-Reischauer and Revised Romanization forms for a Hangul place name. */
export function hangulToLatinVariants(value: string): string[] {
  const nfc = value.normalize('NFC');
  if (!HANGUL_RE.test(nfc)) return [];
  const base = dueumHangulVariant(nfc);
  const firstIdx = nfc.charCodeAt(0) - HANGUL_BASE;
  const firstL = firstIdx >= 0 && firstIdx < 11172 ? Math.floor(firstIdx / 588) : -1;
  const firstV = firstIdx >= 0 && firstIdx < 11172 ? Math.floor((firstIdx % 588) / 28) : -1;
  // Prefer dueum South/GeoNames form when word starts with NK ㄹ->ㅇ/ㄴ or ㄴ->ㅇ (e.g. 룡원리->용원리, 녕변->영변),
  // while keeping the direct MR spelling (e.g. 류담리->ryudamni) as a compact fallback.
  const hasNkInitial = Boolean(base) && (firstL === 5 || (firstL === 2 && DUEUM_N_Y_I_VOWELS.has(firstV)));
  const out: string[] = [];
  const push = (s: string) => { if (s && !out.includes(s)) out.push(s); };
  const primary = hasNkInitial ? base! : nfc;
  push(transliterateHangul(primary, 'mr', false));
  push(transliterateHangul(primary, 'mr', true));
  push(transliterateHangul(primary, 'rr', true));
  push(transliterateHangul(primary, 'rrLiteral', false));
  if (hasNkInitial) {
    push(transliterateHangul(nfc, 'mr', false));
    push(transliterateHangul(nfc, 'mr', true));
  }
  return out;
}

/** Strip NK initial r/n dueum in Latin romanization (e.g. ryongwonni -> yongwonni). */
function stripLatinDueum(norm: string): string {
  if (/^ry[aeiou]/.test(norm)) return norm.slice(1);
  if (/^ny[eiyo]/.test(norm)) return norm.slice(1);
  return norm;
}

/** Map normalized Revised Romanization to stripped McCune-Reischauer form. */
export function latinToMcCune(norm: string): string {
  if (!LATIN_ONLY_RE.test(norm) || norm === 'seoul') return norm;
  let out = stripLatinDueum(norm);
  // Word-initial voiced RR -> voiceless MR stop/affricate.
  if (out.startsWith('g')) out = 'k' + out.slice(1);
  else if (out.startsWith('d')) out = 't' + out.slice(1);
  else if (out.startsWith('b')) out = 'p' + out.slice(1);
  else if (out.startsWith('j')) out = 'ch' + out.slice(1);
  // Distinct RR vowel digraphs -> MR without breves.
  out = out.replace(/yeo/g, 'yo').replace(/eo/g, 'o').replace(/eu/g, 'u');
  // Stop-nasalization + suffix -ri -> -ni (e.g. bugokri -> pugongni, gapri -> kamni, yongwonri -> yongwonni).
  if (/([aeiou])k(?:ri|ni)$/.test(out)) out = out.replace(/([aeiou])k(?:ri|ni)$/, '$1ngni');
  else if (/([aeiou])p(?:ri|ni)$/.test(out)) out = out.replace(/([aeiou])p(?:ri|ni)$/, '$1mni');
  else if (/([aeiou])t(?:ri|ni)$/.test(out)) out = out.replace(/([aeiou])t(?:ri|ni)$/, '$1nni');
  else out = out.replace(/([bcdfghjklmnpqrstvwxyz])ri$/, '$1ni');
  return out;
}

function toggleLatinSuffixRiNi(norm: string): string | null {
  if (/([bcdfghjklmnpqrstvwxyz])ri$/.test(norm)) return norm.replace(/([bcdfghjklmnpqrstvwxyz])ri$/, '$1ni');
  if (/([bcdfghjklmnpqrstvwxyz])ni$/.test(norm)) return norm.replace(/([bcdfghjklmnpqrstvwxyz])ni$/, '$1ri');
  return null;
}

/** Handle Korean ㄴ+ㄹ liquid assimilation (-nri/-nni <-> -lli, e.g. gumanri/kumanni <-> kumalli). */
function toggleLatinLiquidNr(norm: string): string[] {
  const out: string[] = [];
  if (/n(?:ni|ri)$/.test(norm)) out.push(norm.replace(/n(?:ni|ri)$/, 'lli'));
  else if (/lli$/.test(norm)) {
    out.push(norm.replace(/lli$/, 'nni'));
    out.push(norm.replace(/lli$/, 'nri'));
  }
  return out;
}

export const hasKoreanNasalLiquidPattern = (norm: string) =>
  LATIN_ONLY_RE.test(norm) && /(?:n(?:ni|ri)|lli)$/.test(norm);

/**
 * Korean Hangul spelling variants for a query name (used for both initial lookup and union):
 * - `[normalized, dueumHangulVariant?, mr, mrLiquid?, rr, rrLiteral]` (deduped, compact).
 */
export function hangulLookupVariants(value: string): string[] {
  const nfc = value.normalize('NFC');
  const out = [nfc];
  const push = (s: string | null | undefined) => { if (s && !out.includes(s)) out.push(s); };
  push(dueumHangulVariant(nfc));
  for (const latin of hangulToLatinVariants(nfc)) push(latin);
  return out;
}

/** Compact fallback Latin variants when a KR/KP Latin query misses or lacks compatible features. */
export function koreanLatinFallbacks(normalized: string): string[] {
  if (!LATIN_ONLY_RE.test(normalized)) return [];
  const out: string[] = [];
  const push = (s: string | null | undefined) => { if (s && s !== normalized && !out.includes(s)) out.push(s); };
  const mr = latinToMcCune(normalized);
  push(mr);
  for (const liq of toggleLatinLiquidNr(mr)) push(liq);
  const toggled = toggleLatinSuffixRiNi(normalized);
  push(toggled);
  if (toggled) push(latinToMcCune(toggled));
  for (const liq of toggleLatinLiquidNr(normalized)) push(liq);
  push(stripLatinDueum(normalized));
  if (mr !== normalized) push(toggleLatinSuffixRiNi(mr));
  return out;
}

function koreanPhoneticSignatures(raw: string, normalize: (s: string) => string, stripCitySuffix = false): Set<string> {
  const norm = normalize(raw);
  const sigs = new Set<string>();
  if (!norm) return sigs;
  const addStems = (s: string) => {
    sigs.add(s);
    const mr = latinToMcCune(s);
    sigs.add(mr);
    for (const liq of toggleLatinLiquidNr(s)) sigs.add(liq);
    for (const liq of toggleLatinLiquidNr(mr)) sigs.add(liq);
    if (stripCitySuffix && /^[a-z]{4,}si$/.test(s)) {
      const bare = s.slice(0, -2);
      sigs.add(bare);
      sigs.add(latinToMcCune(bare));
    }
  };
  if (hasHangul(norm)) {
    const nfc = norm.normalize('NFC');
    const hangulForms = [nfc, dueumHangulVariant(nfc)];
    if (stripCitySuffix && nfc.length >= 3 && nfc.endsWith('시')) {
      const bare = nfc.slice(0, -1);
      hangulForms.push(bare, dueumHangulVariant(bare));
    }
    for (const h of hangulForms) {
      if (!h) continue;
      for (const l of hangulToLatinVariants(h)) addStems(l);
    }
    return sigs;
  }
  if (LATIN_ONLY_RE.test(norm)) {
    addStems(norm);
    for (const alt of koreanLatinFallbacks(norm)) addStems(alt);
  }
  return sigs;
}

/** Bare settlement stems for a Korean city/county -si/-시/-gun/-군 spelling (used only when compatible features miss). */
export function koreanCityBareFallbacks(raw: string, normalize: (s: string) => string): string[] {
  const norm = normalize(raw);
  if (!norm) return [];
  if (hasHangul(norm)) {
    const nfc = norm.normalize('NFC');
    if (nfc.length >= 3 && nfc.endsWith('시')) return hangulLookupVariants(nfc.slice(0, -1));
    return [];
  }
  if (/^[a-z]{4,}si$/.test(norm)) {
    const bare = norm.slice(0, -2);
    return [bare, ...koreanLatinFallbacks(bare)];
  }
  return [];
}

/** Korean municipal/county admin suffix fallbacks (-시/-군, -si/-gun) when admin lookup finds 0 A records. */
export function koreanAdminSuffixFallbacks(raw: string, normalize: (s: string) => string): string[] {
  const norm = normalize(raw);
  if (!norm) return [];
  const out: string[] = [];
  const push = (s: string) => { if (s && s !== norm && !out.includes(s)) out.push(s); };
  if (hasHangul(norm)) {
    const nfc = norm.normalize('NFC');
    if (/[시군도]$/.test(nfc)) return [];
    for (const suffix of ['시', '군']) {
      for (const v of hangulLookupVariants(nfc + suffix)) push(v);
    }
    return out;
  }
  if (LATIN_ONLY_RE.test(norm) && !/(?:si|gun|do)$/.test(norm)) {
    const mr = latinToMcCune(norm);
    for (const base of new Set([norm, mr])) {
      push(base + 'si');
      push(base + 'gun');
    }
  }
  return out;
}

/** Collect all canonical Hangul and Latin stems for a Korean query (used to collapse nearby non-canonical hamlet aliases). */
export function koreanCanonicalStems(names: string[], normalize: (s: string) => string, stripCitySuffix = false): Set<string> {
  const stems = new Set<string>();
  for (const name of names) {
    const norm = normalize(name);
    if (!norm) continue;
    stems.add(norm);
    for (const s of koreanPhoneticSignatures(name, normalize, stripCitySuffix)) stems.add(s);
    if (stripCitySuffix && hasHangul(norm)) {
      const nfc = norm.normalize('NFC');
      if (nfc.length >= 3 && nfc.endsWith('시')) stems.add(normalize(nfc.slice(0, -1)));
    }
  }
  return stems;
}

/**
 * True when two KR/KP aliases represent a Hangul spelling and its Romanized equivalent
 * (or dueum-paired variants across scripts), so GeoNames' missing Hangul alternate names
 * do not cause the Latin and Hangul aliases to cancel out valid PPL matches.
 */
export function areCrossScriptKoreanEquivalents(
  a: string,
  b: string,
  normalize: (s: string) => string,
  stripCitySuffix = false,
): boolean {
  if (hasHangul(a) === hasHangul(b)) return false;
  const sigA = koreanPhoneticSignatures(a, normalize, stripCitySuffix);
  const sigB = koreanPhoneticSignatures(b, normalize, stripCitySuffix);
  if (!sigA.size || !sigB.size) return false;
  for (const s of sigA) if (sigB.has(s)) return true;
  return false;
}

/** Partition KP/KR aliases so cross-script Hangul+Latin equivalents form one group rather than narrowing away PPL hits. */
export function groupKoreanAliases(aliases: string[], normalize: (s: string) => string, stripCitySuffix = false): string[][] {
  const groups: string[][] = [];
  for (const alias of aliases) {
    const target = groups.find(g => g.some(existing => areCrossScriptKoreanEquivalents(existing, alias, normalize, stripCitySuffix)));
    if (target) target.push(alias);
    else groups.push([alias]);
  }
  return groups;
}
