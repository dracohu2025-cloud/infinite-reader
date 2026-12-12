import { formatGeoLineDegree } from '../../../shared/textAtlas';

export interface GeoLineResolution {
  id: string;
  modernName: string;
  axis: 'lat' | 'lon';
  degree: number;
  defaultCoordinates: [number, number];
  defaultFocusSpan?: [number, number];
  anchorCountries?: readonly string[];
}

interface ParsedAxisDegree {
  axis: 'lat' | 'lon';
  degree: number;
  defaultLon?: number;
  defaultLat?: number;
  defaultFocusSpan?: [number, number];
  anchorCountries?: readonly string[];
}

const CANONICAL_LINES: Readonly<Record<string, ParsedAxisDegree>> = {
  // Historically anchored parallels & meridians
  三八线: { axis: 'lat', degree: 38, defaultLon: 127, defaultFocusSpan: [124.2, 129.6], anchorCountries: ['KP', 'KR'] },
  北纬三八线: { axis: 'lat', degree: 38, defaultLon: 127, defaultFocusSpan: [124.2, 129.6], anchorCountries: ['KP', 'KR'] },
  '38th parallel': { axis: 'lat', degree: 38, defaultLon: 127, defaultFocusSpan: [124.2, 129.6], anchorCountries: ['KP', 'KR'] },
  '38th parallel north': { axis: 'lat', degree: 38, defaultLon: 127, defaultFocusSpan: [124.2, 129.6], anchorCountries: ['KP', 'KR'] },
  'thirty eighth parallel': { axis: 'lat', degree: 38, defaultLon: 127, defaultFocusSpan: [124.2, 129.6], anchorCountries: ['KP', 'KR'] },
  'thirty eighth parallel north': { axis: 'lat', degree: 38, defaultLon: 127, defaultFocusSpan: [124.2, 129.6], anchorCountries: ['KP', 'KR'] },
  一七线: { axis: 'lat', degree: 17, defaultLon: 107, defaultFocusSpan: [105.5, 109.5], anchorCountries: ['VN'] },
  北纬一七线: { axis: 'lat', degree: 17, defaultLon: 107, defaultFocusSpan: [105.5, 109.5], anchorCountries: ['VN'] },
  '17th parallel': { axis: 'lat', degree: 17, defaultLon: 107, defaultFocusSpan: [105.5, 109.5], anchorCountries: ['VN'] },
  '17th parallel north': { axis: 'lat', degree: 17, defaultLon: 107, defaultFocusSpan: [105.5, 109.5], anchorCountries: ['VN'] },
  'seventeenth parallel': { axis: 'lat', degree: 17, defaultLon: 107, defaultFocusSpan: [105.5, 109.5], anchorCountries: ['VN'] },
  'seventeenth parallel north': { axis: 'lat', degree: 17, defaultLon: 107, defaultFocusSpan: [105.5, 109.5], anchorCountries: ['VN'] },

  // Standard global graticule circles
  赤道: { axis: 'lat', degree: 0 },
  '0度纬线': { axis: 'lat', degree: 0 },
  零度纬线: { axis: 'lat', degree: 0 },
  equator: { axis: 'lat', degree: 0 },
  theequator: { axis: 'lat', degree: 0 },
  北回归线: { axis: 'lat', degree: 23.436 },
  'tropic of cancer': { axis: 'lat', degree: 23.436 },
  'northern tropic': { axis: 'lat', degree: 23.436 },
  南回归线: { axis: 'lat', degree: -23.436 },
  'tropic of capricorn': { axis: 'lat', degree: -23.436 },
  'southern tropic': { axis: 'lat', degree: -23.436 },
  北极圈: { axis: 'lat', degree: 66.564 },
  'arctic circle': { axis: 'lat', degree: 66.564 },
  南极圈: { axis: 'lat', degree: -66.564 },
  'antarctic circle': { axis: 'lat', degree: -66.564 },
  本初子午线: { axis: 'lon', degree: 0, defaultLat: 35 },
  格林尼治子午线: { axis: 'lon', degree: 0, defaultLat: 35 },
  格林威治子午线: { axis: 'lon', degree: 0, defaultLat: 35 },
  '0度经线': { axis: 'lon', degree: 0, defaultLat: 35 },
  零度经线: { axis: 'lon', degree: 0, defaultLat: 35 },
  'prime meridian': { axis: 'lon', degree: 0, defaultLat: 35 },
  'greenwich meridian': { axis: 'lon', degree: 0, defaultLat: 35 },
  '180度经线': { axis: 'lon', degree: 180 },
  '180°经线': { axis: 'lon', degree: 180 },
  '180th meridian': { axis: 'lon', degree: 180 },
};

const HAN_CHAR_MAP: Readonly<Record<string, string>> = {
  緯: '纬',
  經: '经',
  線: '线',
  歸: '归',
  極: '极',
  兩: '两',
  〇: '零',
};

const HAN_DIGITS: Readonly<Record<string, number>> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function normalizeGeoExpr(raw: string): string {
  return raw
    .trim()
    .replace(/[「」『』“”"()（）]/g, '')
    .replace(/[緯經線歸極兩〇]/g, ch => HAN_CHAR_MAP[ch] ?? ch)
    .toLowerCase()
    .replace(/[-—–·]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseChineseNumeral(text: string): number | null {
  if (!/^[零一二两三四五六七八九十百]+$/.test(text)) return null;
  if (!text.includes('十') && !text.includes('百')) {
    // Support conversational shorthand like 北纬三八 (38) or 东经一二零 (120).
    if (text.length === 1) return HAN_DIGITS[text] ?? null;
    if ((text.length === 2 || text.length === 3) && HAN_DIGITS[text[0]!] !== 0) {
      let total = 0;
      for (const ch of text) total = total * 10 + (HAN_DIGITS[ch] ?? 0);
      return total;
    }
    return null;
  }
  let total = 0, current = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch in HAN_DIGITS) {
      current = HAN_DIGITS[ch]!;
    } else if (ch === '百') {
      if (current === 0) return null;
      total += current * 100;
      current = 0;
    } else if (ch === '十') {
      total += (current || (i === 0 ? 1 : 0)) * 10;
      current = 0;
    }
  }
  return total + current;
}

function validateAndNormalize(axis: 'lat' | 'lon', signedDegree: number): number | null {
  if (!Number.isFinite(signedDegree)) return null;
  if (axis === 'lat') {
    // Poles (±90°) are single points, not visible parallel circles.
    if (Math.abs(signedDegree) >= 90) return null;
  } else {
    if (Math.abs(signedDegree) > 180) return null;
    if (Math.abs(signedDegree + 180) < 1e-6 || Math.abs(signedDegree - 180) < 1e-6) return 180;
  }
  const rounded = Number(signedDegree.toFixed(4));
  return Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
}

function toSignedDegree(axis: 'lat' | 'lon', sign: 1 | -1, deg: number, min = 0, sec = 0): number | null {
  if (!Number.isFinite(deg) || !Number.isFinite(min) || !Number.isFinite(sec)) return null;
  if (deg < 0 || min < 0 || min >= 60 || sec < 0 || sec >= 60) return null;
  if ((min > 0 || sec > 0) && !Number.isInteger(deg)) return null;
  return validateAndNormalize(axis, sign * (deg + min / 60 + sec / 3600));
}

function parseSingleGeoLineExpr(raw: string): ParsedAxisDegree | null {
  const normalized = normalizeGeoExpr(raw);
  if (!normalized) return null;

  const canonicalKey = normalized.replace(/^(?:the|across|along)\s+/i, '');
  if (Object.hasOwn(CANONICAL_LINES, canonicalKey)) return CANONICAL_LINES[canonicalKey]!;
  const noSpaceKey = canonicalKey.replace(/\s+/g, '');
  if (Object.hasOwn(CANONICAL_LINES, noSpaceKey)) return CANONICAL_LINES[noSpaceKey]!;

  // Chinese prefix: 北纬38° / 北纬38度15分 / 北纬三十八度线 / 东经120°线
  const zhMatch = /^(?:沿|沿着)?(北纬|南纬|东经|西经)\s*(.+?)\s*(?:纬线|经线|线)?$/.exec(normalized);
  if (zhMatch) {
    const dir = zhMatch[1]!;
    const axis: 'lat' | 'lon' = dir === '北纬' || dir === '南纬' ? 'lat' : 'lon';
    const sign: 1 | -1 = dir === '北纬' || dir === '东经' ? 1 : -1;
    const body = zhMatch[2]!.trim();

    const dmsMatch = /^(\d+(?:\.\d+)?)\s*(?:°|度)?(?:\s*(\d+(?:\.\d+)?)\s*(?:分|[′'’]))?(?:\s*(\d+(?:\.\d+)?)\s*(?:秒|[″"”]))?$/.exec(body);
    if (dmsMatch) {
      const deg = toSignedDegree(axis, sign, Number(dmsMatch[1]), dmsMatch[2] ? Number(dmsMatch[2]) : 0, dmsMatch[3] ? Number(dmsMatch[3]) : 0);
      if (deg === null) return null;
      return axis === 'lat' && deg === 38 ? CANONICAL_LINES.三八线 : { axis, degree: deg };
    }
    const hanNumMatch = /^([零一二两三四五六七八九十百]+)\s*(?:度|°)?$/.exec(body);
    if (hanNumMatch) {
      const parsedNum = parseChineseNumeral(hanNumMatch[1]!);
      if (parsedNum === null) return null;
      const deg = validateAndNormalize(axis, sign * parsedNum);
      if (deg === null) return null;
      return axis === 'lat' && deg === 38 ? CANONICAL_LINES.三八线 : { axis, degree: deg };
    }
    return null;
  }

  // English / symbolic forms: N38°, 38°N, 38°15′N, 38th parallel north, 120th meridian west
  const ordinalMatch = /^(?:the\s+)?(\d{1,3})(?:st|nd|rd|th)?\s+(parallel|meridian)(?:\s+(north|south|east|west))?$/i.exec(canonicalKey);
  if (ordinalMatch) {
    const num = Number(ordinalMatch[1]);
    const kind = ordinalMatch[2]!.toLowerCase();
    const dir = ordinalMatch[3]?.toLowerCase();
    if (kind === 'parallel' && (!dir || dir === 'north' || dir === 'south')) {
      if (!dir && num !== 38 && num !== 17) return null;
      const sign: 1 | -1 = dir === 'south' ? -1 : 1;
      const deg = validateAndNormalize('lat', sign * num);
      if (deg === null) return null;
      return deg === 38 ? CANONICAL_LINES.三八线 : deg === 17 ? CANONICAL_LINES.一七线 : { axis: 'lat', degree: deg };
    }
    if (kind === 'meridian' && (dir === 'east' || dir === 'west' || (!dir && num === 180))) {
      const sign: 1 | -1 = dir === 'west' ? -1 : 1;
      const deg = validateAndNormalize('lon', sign * num);
      if (deg === null) return null;
      return { axis: 'lon', degree: deg };
    }
    return null;
  }

  const prefixSymbol = /^([nsew])\s*(\d+(?:\.\d+)?)(?:\s*(?:°|deg|degrees?))?(?:\s*(\d+(?:\.\d+)?)\s*[′'’m])?(?:\s*(\d+(?:\.\d+)?)\s*[″"”s])?\s*(?:line|parallel|meridian)?$/i.exec(canonicalKey);
  if (prefixSymbol) {
    const dir = prefixSymbol[1]!.toLowerCase();
    const axis: 'lat' | 'lon' = dir === 'n' || dir === 's' ? 'lat' : 'lon';
    const sign: 1 | -1 = dir === 'n' || dir === 'e' ? 1 : -1;
    const deg = toSignedDegree(axis, sign, Number(prefixSymbol[2]), prefixSymbol[3] ? Number(prefixSymbol[3]) : 0, prefixSymbol[4] ? Number(prefixSymbol[4]) : 0);
    return deg === null ? null : { axis, degree: deg };
  }

  const suffixSymbol = /^(?:(?:latitude|lat|longitude|lon|lng)\s+)?(\d+(?:\.\d+)?)(?:\s*(?:°|deg|degrees?))?(?:\s*(\d+(?:\.\d+)?)\s*[′'’m])?(?:\s*(\d+(?:\.\d+)?)\s*[″"”s])?(?:\s*°)?\s*(north|south|east|west|[nsew])(?:\s+(?:latitude|longitude|parallel|meridian|line))?$/i.exec(canonicalKey);
  if (suffixSymbol) {
    const dir = suffixSymbol[4]!.toLowerCase();
    const hasUnit = /°|deg|°|[′'’m]|[″"”s]|north|south|east|west|latitude|longitude|parallel|meridian|line/i.test(canonicalKey);
    if (!hasUnit) return null;
    const axis: 'lat' | 'lon' = dir === 'n' || dir === 's' || dir === 'north' || dir === 'south' ? 'lat' : 'lon';
    const sign: 1 | -1 = dir === 'n' || dir === 'north' || dir === 'e' || dir === 'east' ? 1 : -1;
    const deg = toSignedDegree(axis, sign, Number(suffixSymbol[1]), suffixSymbol[2] ? Number(suffixSymbol[2]) : 0, suffixSymbol[3] ? Number(suffixSymbol[3]) : 0);
    return deg === null ? null : { axis, degree: deg };
  }

  return null;
}

const LINE_TERM_HINT = /(?:[三一]八|一七|北纬|南纬|东经|西经|赤道|回归|极圈|子午|[緯經緯線度°]|parallel|meridian|equator|tropic|arctic|antarctic|\d)/i;

/**
 * Deterministically resolve explicit latitude/longitude expressions and canonical geographical circles.
 * Military frontlines and non-graticule boundaries (e.g. Kansas Line, Maginot Line) always return null.
 */
export function parseGeoLine(name: string, aliases: readonly string[] = []): GeoLineResolution | null {
  const primary = parseSingleGeoLineExpr(name);
  const parsedAliases = aliases.map(parseSingleGeoLineExpr).filter((item): item is ParsedAxisDegree => item !== null);

  if (primary) {
    // Reject contradictory alias coordinates cleanly, matching strict gazetteer alias verification.
    if (parsedAliases.some(a => a.axis !== primary.axis || Math.abs(a.degree - primary.degree) > 0.1)) {
      return null;
    }
    const mergedAnchorCountries = primary.anchorCountries ?? parsedAliases.find(a => a.anchorCountries)?.anchorCountries;
    const mergedFocusSpan = primary.defaultFocusSpan ?? parsedAliases.find(a => a.defaultFocusSpan)?.defaultFocusSpan;
    const mergedDefaultLon = primary.defaultLon ?? parsedAliases.find(a => a.defaultLon !== undefined)?.defaultLon;
    const mergedDefaultLat = primary.defaultLat ?? parsedAliases.find(a => a.defaultLat !== undefined)?.defaultLat;
    return toResolution({
      ...primary,
      ...(mergedAnchorCountries ? { anchorCountries: mergedAnchorCountries } : {}),
      ...(mergedFocusSpan ? { defaultFocusSpan: mergedFocusSpan } : {}),
      ...(mergedDefaultLon !== undefined ? { defaultLon: mergedDefaultLon } : {}),
      ...(mergedDefaultLat !== undefined ? { defaultLat: mergedDefaultLat } : {}),
    });
  }

  if (!LINE_TERM_HINT.test(normalizeGeoExpr(name)) || !parsedAliases.length) return null;
  const first = parsedAliases[0]!;
  if (parsedAliases.some(a => a.axis !== first.axis || Math.abs(a.degree - first.degree) > 0.1)) return null;
  return toResolution(first);
}

function toResolution(parsed: ParsedAxisDegree): GeoLineResolution {
  const defaultCoordinates: [number, number] = parsed.axis === 'lat'
    ? [parsed.defaultLon ?? 0, parsed.degree]
    : [parsed.degree, parsed.defaultLat ?? 0];
  return {
    id: `geoline:${parsed.axis}:${parsed.degree}`,
    modernName: formatGeoLineDegree(parsed),
    axis: parsed.axis,
    degree: parsed.degree,
    defaultCoordinates,
    ...(parsed.defaultFocusSpan ? { defaultFocusSpan: parsed.defaultFocusSpan } : {}),
    ...(parsed.anchorCountries ? { anchorCountries: parsed.anchorCountries } : {}),
  };
}

const PASSAGE_GEO_LINE_HINT = /(?:(?:北纬|南纬|东经|西经)\s*(?:\d|[零〇一二两三四五六七八九十百])|(?:三八|一七|本初子午|格林[尼威]治子午)[线線]|赤道|[南北](?:回[归歸][线線]?|[极極]圈)|\b\d{1,3}(?:\.\d+)?\s*°\s*[NSEW]\b|\b(?:equator|prime\s+meridian|tropic\s+of\s+(?:cancer|capricorn)|(?:38th|17th)\s+parallel)\b)/i;

/** Conservative detector used only to decide whether pre-v18 cached text without any line should be eligible for refresh. */
export function textMayContainGeoLine(text: string): boolean {
  return PASSAGE_GEO_LINE_HINT.test(text);
}
