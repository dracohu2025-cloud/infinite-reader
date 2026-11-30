import pairs from './data/han-spellings.json';

// Each entry has two Unicode code points, including supplementary-plane Han.
const toTraditional = new Map<string, string>();
const toSimplified = new Map<string, string>();
for (const [simple, traditional] of pairs) {
  toTraditional.set(simple, traditional);
  toSimplified.set(traditional, simple);
}

// In Chinese toponyms, simplified 台 corresponds to traditional 臺 (e.g. 台湾/臺灣, 台中港/臺中港),
// while OpenCC's strict 1-to-1 character table omits 台 due to non-geographic 檯/颱.
const toponymTraditional = new Map(toTraditional).set('台', '臺');
const toponymSimplified = new Map(toSimplified).set('臺', '台');

/** Whole-name spellings using reversible pairs plus unambiguous toponym variants, never word translations. */
export function alternateHanSpellings(name: string): string[] {
  if (!/^\p{Script=Han}+$/u.test(name)) return [];
  const characters = [...name];
  const spellings = [toTraditional, toponymTraditional, toponymSimplified]
    .map(table => characters.map(c => table.get(c) ?? c).join(''));
  if (name.includes('臺')) spellings.push(name.replace(/臺/g, '台'));
  return [...new Set(spellings)].filter(spelling => spelling !== name);
}
