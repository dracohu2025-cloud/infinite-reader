import { gunzipSync } from 'fflate';
import { frameTextAtlasPlaces, type TextAtlasPlace, type TextAtlasResult } from '../../../shared/textAtlas';
import { sha256Hex, HttpError } from '../lib/util';
import manifest from './data/text-gazetteer.json';
import { parseGeoLine, textMayContainGeoLine } from './geoLine';
import { alternateHanSpellings } from './hanSpellings';
import {
  groupKoreanAliases,
  hangulLookupVariants,
  hasHangul,
  hasKoreanNasalLiquidPattern,
  isKoreanCountry,
  koreanAdminSuffixFallbacks,
  koreanCanonicalStems,
  koreanCityBareFallbacks,
  koreanLatinFallbacks,
} from './koreanPlace';

// Bumping clears previously cached empty/unresolved text-atlas outputs after user confirmation.
export const TEXT_RESOLVER_VERSION = 18;
const MOUNTAIN_CODES = ['MT', 'MTS', 'PK', 'VLC'];
const ISLAND_CODES = ['ISL', 'ISLS', 'ATOL', 'ISLX'];
const DEPENDENT_TERRITORY_CODES = ['PCLD', 'PCLF', 'PCLS', 'PCLIX', 'TERR'];
const TOP_LEVEL_POLITY_CODES = ['PCLI', 'PCL', ...DEPENDENT_TERRITORY_CODES];
const ISLAND_POLITY_CODES = ['PCLI', 'PCL', 'ADM1'];
const EXPLICIT_ISLAND_NAME = /[岛島屿嶼礁]$|\b(?:island|islands|isle|isles|atoll|atolls|archipelago)\b/i;
const SUBNATIONAL_ADMIN_NAME = /[省州县縣区區市郡府]$/;
const SUBNATIONAL_ADMIN_ALIAS = /\b(?:province|state|county|district|parish|borough|prefecture|city|municipality|department|commune|canton|region)\b/i;
const NON_CITY_ADMIN_NAME = /[省州县縣区區道府郡乡鄉镇鎮村]$/;
const CITY_SEAT_CODE = /^(PPLC|PPLA[2-5]?)$/;
const ISO_SUBTERRITORY_CODES: Readonly<Record<string, readonly string[]>> = { CN: ['TW', 'HK', 'MO'] };
const HARBOR_BAY_CODES = ['BAY', 'BAYS', 'GULF', 'HBR', 'HBRX', 'COVE', 'INLT', 'SD', 'FJD', 'FJDS', 'LGN', 'LGNS', 'ANCH', 'RDST'];
const STATE_COUNTRIES = new Set(['US', 'AU', 'DE', 'AT', 'CH', 'BR', 'MX', 'IN', 'MY', 'MM', 'FM', 'NG', 'ET', 'VE', 'RU']);
const BARE_HAN_NAME = /^\p{Script=Han}{2,}$/u;
const FORMAL_PLACE_SUFFIX = /[州省市县縣区區道府郡乡鄉镇鎮村岛島群山峰岭嶺河江海港湾灣关關]$/;
const FORMAL_CITY_SUFFIX_BLOCK = /[省市县縣区區道府郡乡鄉镇鎮村城岛島群]$/;

/** Refresh affected legacy results only after explicit generation consent. */
export function reusableTextResult(result: TextAtlasResult, resolverVersion?: number, text?: string) {
  if ((resolverVersion ?? 0) < 18 && text && textMayContainGeoLine(text) && !result.map?.places.some(p => !!p.line)) {
    return false;
  }
  const hasMountainFix = resolverVersion !== undefined && resolverVersion >= 2 && resolverVersion < TEXT_RESOLVER_VERSION;
  return resolverVersion === TEXT_RESOLVER_VERSION || (result.status === 'ready' && !result.unresolved.length
    && !!result.map && (hasMountainFix || result.map.places.every(p => !MOUNTAIN_CODES.includes(p.featureCode))));
}

// Alias metadata: language code, historical flag, valid-from, valid-to (source strings).
export type GeoAlias = [string, boolean, string, string];
export type GeoRecord = [string, string, number, number, string, string, string, string, string, GeoAlias[]];
export type PlaceKind = 'pass' | 'city' | 'settlement' | 'admin' | 'island' | 'harbor_bay' | 'mountain' | 'mountain_range' | 'river' | 'site' | 'geo_line' | 'unknown';
export interface PlaceQuery { name: string; aliases: string[]; kind: PlaceKind; country: string; region?: string }
export const normalizePlace = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const nameVariants = (name: string, query: PlaceQuery) => {
  if (isKoreanCountry(query.country) && hasHangul(name)) {
    return hangulLookupVariants(normalizePlace(name));
  }
  // GeoNames may list only the formal 市 name for a Chinese city. Treat its
  // short/formal spelling as one name group, not contradictory alias evidence.
  if (query.country !== 'CN' || query.kind !== 'city' || !/^\p{Script=Han}{2,}$/u.test(name) || /[县縣区區省乡鄉镇鎮村]$/.test(name)) return [name];
  return [name, name.endsWith('市') ? name.slice(0, -1) : `${name}市`];
};
export interface GazetteerManifest {
  format: number; shards: number; objects: { key: string }[]; ranges: number[][];
}
export const MAX_GAZETTEER_SHARD_BYTES = 4 * 1024 * 1024;

export function gazetteerLookup(bucket: R2Bucket, config: GazetteerManifest = manifest) {
  // A small request-local cache bounds memory even when a passage names many places.
  const cache = new Map<number, Promise<Record<string, GeoRecord[]>>>();
  return async (name: string, country: string): Promise<GeoRecord[]> => {
    const normalized = normalizePlace(name);
    if (!normalized || !/^[A-Z]{2}$/.test(country)) return [];
    const key = `${country}:${normalized}`, shard = parseInt((await sha256Hex(key)).slice(0, 3), 16);
    let pending = cache.get(shard);
    if (!pending) {
      pending = (async () => {
        const range = config.ranges[shard], pack = config.objects[shard >> 8];
        if (config.format !== 2 || config.shards !== 4096 || !range || !pack || range[2]! > MAX_GAZETTEER_SHARD_BYTES) {
          throw new HttpError(503, 'gazetteer_unavailable', '地名库暂不可用，请稍后重试。');
        }
        const [offset, length, rawLength] = range;
        const object = await bucket.get(pack.key, { range: { offset, length } });
        if (!object) throw new HttpError(503, 'gazetteer_unavailable', '地名库暂不可用，请稍后重试。');
        const compressed = new Uint8Array(await object.arrayBuffer());
        if (compressed.length !== length) throw new HttpError(503, 'gazetteer_unavailable', '地名库暂不可用，请稍后重试。');
        const raw = gunzipSync(compressed, { out: new Uint8Array(rawLength!) });
        return JSON.parse(new TextDecoder().decode(raw));
      })();
      cache.set(shard, pending);
      if (cache.size > 2) cache.delete(cache.keys().next().value!);
    }
    return (await pending)[key] ?? [];
  };
}

const compatible = (r: GeoRecord, kind: PlaceKind) => {
  switch (kind) {
    case 'pass': return r[5] === 'PASS';
    case 'city': case 'settlement': return r[4] === 'P';
    case 'admin': return r[4] === 'A';
    case 'island': return r[4] === 'T' && ISLAND_CODES.includes(r[5]);
    case 'harbor_bay': return (r[4] === 'H' && HARBOR_BAY_CODES.includes(r[5])) || ((r[4] === 'S' || r[4] === 'L') && r[5] === 'PRT');
    case 'mountain': return MOUNTAIN_CODES.includes(r[5]);
    case 'mountain_range': return r[5] === 'MTS';
    case 'river': return ['STM', 'STMS'].includes(r[5]);
    case 'site': return r[4] === 'S';
    default: return true;
  }
};
const distance = (a: [number, number], b: [number, number]) => {
  const rad = Math.PI / 180, lat = (b[1] - a[1]) * rad, lon = (b[0] - a[0]) * rad;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(Math.sin(lat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(lon / 2) ** 2)));
};

type PlaceLookup = (name: string, country: string) => Promise<GeoRecord[]>;

function adminSuffixes(country: string) {
  if (country === 'JP') return ['县', '府'];
  return STATE_COUNTRIES.has(country) ? ['州', '省'] : ['省', '州'];
}

function citySuffixes(country: string) {
  return country === 'KR' ? ['市', '广域市'] : ['市'];
}

const isKoreanSettlementFallback = (r: GeoRecord) =>
  (r[4] === 'A' && (r[5] === 'ADM3' || r[5] === 'ADM4')) || (r[4] === 'L' && r[5] === 'LCTY');

const hasKoreanSettlementClass = (kind: PlaceKind) => kind === 'settlement' || kind === 'unknown';

function isDuplicateKoreanLocality(anchor: GeoRecord, other: GeoRecord) {
  const sameProvince = Boolean(anchor[6] && anchor[6] !== '00' && anchor[6] === other[6]);
  // A KP/KR rural ri/myeon ADM3/ADM4 polygon centroid often sits 6-12 km from its populated center.
  const radius = other[4] === 'A' ? (sameProvince ? 15 : 5) : (sameProvince ? 8 : 5);
  return distance([anchor[2], anchor[3]], [other[2], other[3]]) <= radius;
}

/** Keep Korean P settlements while preserving non-co-located ADM3/4 (then LCTY) villages across other counties. */
function selectKoreanSettlementCandidates(pool: GeoRecord[]): GeoRecord[] {
  const ppls = pool.filter(r => r[4] === 'P');
  const admins = pool.filter(r => r[4] === 'A').filter(a => !ppls.some(p => isDuplicateKoreanLocality(p, a)));
  const lctys = pool.filter(r => r[4] === 'L').filter(l =>
    !ppls.some(p => isDuplicateKoreanLocality(p, l))
    && !admins.some(a => distance([a[2], a[3]], [l[2], l[3]]) <= 5));
  return [...ppls, ...admins, ...lctys];
}

function collapseKoreanLocalDuplicates(rows: GeoRecord[], query: PlaceQuery): GeoRecord[] {
  if (!isKoreanCountry(query.country) || rows.length <= 1) return rows;
  const explicitFacility = /[站场場]$|[역공항]$|\b(?:station|airfield|airport)\b/i;
  let current = rows;
  // Under kind='unknown', incidental co-located RSTN/AIRF rows (<= 25 km from a matching P settlement)
  // must not block town resolution unless a station or airfield was explicitly named.
  if (query.kind === 'unknown' && ![query.name, ...query.aliases].some(n => explicitFacility.test(n))) {
    const settlements = current.filter(r => r[4] === 'P');
    const allIncidental = settlements.length > 0 && current.every(r =>
      r[4] === 'P' || (r[4] === 'S' && (r[5] === 'RSTN' || r[5] === 'AIRF')
        && settlements.some(p => distance([p[2], p[3]], [r[2], r[3]]) <= 25)));
    if (allIncidental) current = settlements;
  }
  if (hasKoreanSettlementClass(query.kind)) {
    const ppls = current.filter(r => r[4] === 'P');
    if (ppls.length) {
      current = current.filter(r => !isKoreanSettlementFallback(r) || !ppls.some(p => isDuplicateKoreanLocality(p, r)));
    }
  }
  const stems = koreanCanonicalStems([query.name, ...query.aliases], normalizePlace, query.kind === 'city');
  // In KR, villages retained their historic names (unlike 1950s KP renamings). Inside a single province
  // that already has a canonical P match, drop same-province P records whose primary name is unrelated
  // (e.g. a neighboring Ha-prefixed hamlet carrying only a Romanized alias).
  if (query.country === 'KR' && current.filter(r => r[4] === 'P').length > 1) {
    const canonicalAdm1s = new Set(
      current.filter(r => r[4] === 'P' && r[6] && r[6] !== '00' && stems.has(normalizePlace(r[1]))).map(r => r[6]),
    );
    if (canonicalAdm1s.size) {
      current = current.filter(r =>
        r[4] !== 'P' || !canonicalAdm1s.has(r[6]) || stems.has(normalizePlace(r[1])),
      );
    }
  }
  // Inside a single <= 25 km locality, suppress secondary-alias or adm1='00' hamlets
  // when a unique candidate has a real ADM1 code and matches the query's canonical primary name.
  if (current.length > 1 && current.every(r => r[4] === 'P')) {
    const canonical = current.filter(r => r[6] && r[6] !== '00' && stems.has(normalizePlace(r[1])));
    if (canonical.length === 1) {
      const primary = canonical[0]!;
      const allLocalAliases = current.every(r => r[0] === primary[0] || (
        !stems.has(normalizePlace(r[1]))
        && (!r[6] || r[6] === '00' || r[6] === primary[6])
        && distance([primary[2], primary[3]], [r[2], r[3]]) <= 25
      ));
      if (allLocalAliases) current = [primary];
    }
  }
  return current;
}

async function lookupNameGroup(
  names: string[],
  country: string,
  lookup: PlaceLookup,
  allowHanFallback = true,
  accept?: (row: GeoRecord) => boolean,
  koreanKind?: PlaceKind,
) {
  const matches = new Map<string, GeoRecord>(), formalCityRows: GeoRecord[] = [];
  const collect = async (spellings: Iterable<string>) => {
    for (const spelling of spellings) {
      for (const row of await lookup(spelling, country)) {
        if (row[8] !== country) continue;
        matches.set(row[0], row);
        if (spelling.endsWith('市')) formalCityRows.push(row);
      }
    }
  };
  const seen = new Set<string>();
  const uniqueNames: string[] = [];
  for (const name of names) {
    const norm = normalizePlace(name);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    uniqueNames.push(name);
  }
  await collect(uniqueNames.length ? uniqueNames : names);
  const needsKoreanSettlementFallback = isKoreanCountry(country) && koreanKind === 'unknown'
    && matches.size > 0 && [...matches.values()].every(isKoreanSettlementFallback);
  // Pure Romanized KP/KR -nri/-nni/-lli names split across MR/RR GeoNames shards even when an outer province matches.
  const needsKoreanLiquidFallback = isKoreanCountry(country)
    && !names.some(hasHangul)
    && (koreanKind === 'settlement' || koreanKind === 'unknown' || koreanKind === 'city')
    && [...seen].some(hasKoreanNasalLiquidPattern);
  let exactSatisfied = matches.size > 0 && (!accept || [...matches.values()].some(accept))
    && !needsKoreanSettlementFallback && !needsKoreanLiquidFallback;
  if (exactSatisfied) return { matches, formalCityRows, converted: false };
  // For KP/KR names whose exact spelling is absent or lacks compatible features
  // (e.g. RR Yongwon-ri vs MR Yongwon-ni, Kaechon-si ADM2 vs Kaechon PPL, or admin suffixes),
  // query compact Korean fallbacks without treating them as uncertain Han variants.
  if (isKoreanCountry(country)) {
    const latinFallbacks: string[] = [];
    for (const norm of seen) {
      for (const alt of koreanLatinFallbacks(norm)) {
        if (!seen.has(alt)) {
          seen.add(alt);
          latinFallbacks.push(alt);
        }
      }
    }
    if (latinFallbacks.length) {
      await collect(latinFallbacks);
      exactSatisfied = matches.size > 0 && (!accept || [...matches.values()].some(accept));
      if (exactSatisfied) return { matches, formalCityRows, converted: false };
    }
    if (koreanKind === 'city' || koreanKind === 'admin') {
      const suffixFallbacks: string[] = [];
      for (const name of names) {
        const candidates = koreanKind === 'city'
          ? koreanCityBareFallbacks(name, normalizePlace)
          : koreanAdminSuffixFallbacks(name, normalizePlace);
        for (const alt of candidates) {
          const norm = normalizePlace(alt);
          if (norm && !seen.has(norm)) {
            seen.add(norm);
            suffixFallbacks.push(alt);
          }
        }
      }
      if (suffixFallbacks.length) {
        await collect(suffixFallbacks);
        exactSatisfied = matches.size > 0 && (!accept || [...matches.values()].some(accept));
        if (exactSatisfied) return { matches, formalCityRows, converted: false };
      }
    }
  }
  if (!allowHanFallback) return { matches, formalCityRows, converted: false };
  const exactIds = new Set(matches.keys());
  await collect(new Set(names.flatMap(name => alternateHanSpellings(normalizePlace(name)))));
  const converted = [...matches.keys()].some(id => !exactIds.has(id));
  return { matches, formalCityRows, converted };
}

/** Try formal Han administrative suffixes when GeoNames omits the short Chinese state/province spelling. */
async function lookupAdminSuffixes(name: string, country: string, lookup: PlaceLookup, allowHanFallback: boolean, accept: (rows: GeoRecord[]) => boolean) {
  const base = normalizePlace(name);
  if (!BARE_HAN_NAME.test(base) || FORMAL_PLACE_SUFFIX.test(base)) return null;
  for (const suffix of adminSuffixes(country)) {
    const group = await lookupNameGroup([`${base}${suffix}`], country, lookup, allowHanFallback);
    if (accept([...group.matches.values()])) return group;
  }
  return null;
}

/** Try formal Han city suffixes (市 / KR 广域市) when GeoNames omits the short Chinese city spelling. */
async function lookupCitySuffixes(name: string, country: string, lookup: PlaceLookup, allowHanFallback: boolean, accept: (rows: GeoRecord[]) => boolean) {
  const base = normalizePlace(name);
  if (!BARE_HAN_NAME.test(base) || FORMAL_CITY_SUFFIX_BLOCK.test(base)) return null;
  for (const suffix of citySuffixes(country)) {
    const group = await lookupNameGroup([`${base}${suffix}`], country, lookup, allowHanFallback, r => compatible(r, 'city'));
    if (accept([...group.matches.values()])) return group;
  }
  return null;
}

type RegionEntry = { code?: string; converted: boolean; wholePolity?: boolean };

/** Prefer a unique top-level polity over its subordinate ADM1-5/ADM1H divisions in the same country. */
function preferTopLevelPolity(rows: GeoRecord[]): GeoRecord[] {
  const polities = rows.filter(r => r[4] === 'A' && TOP_LEVEL_POLITY_CODES.includes(r[5]));
  if (polities.length !== 1) return rows;
  const polity = polities[0]!;
  return rows.every(r => r[0] === polity[0] || (r[4] === 'A' && /^ADM[1-5]H?$/.test(r[5]) && r[8] === polity[8]))
    ? [polity]
    : rows;
}

async function resolveRegion(region: string, country: string, lookup: PlaceLookup, regions: Map<string, RegionEntry>) {
  if (!region) return undefined;
  const cacheKey = `${country}:${normalizePlace(region) || region}`;
  if (!regions.has(cacheKey)) {
    const adminLookup = async (name: string, cc: string) => (await lookup(name, cc))
      .filter(r => r[4] === 'A' && (r[5] === 'ADM1' || TOP_LEVEL_POLITY_CODES.includes(r[5])));
    const regionNames = isKoreanCountry(country) && hasHangul(region)
      ? hangulLookupVariants(normalizePlace(region))
      : [region];
    let { matches, converted } = await lookupNameGroup(regionNames, country, adminLookup);
    if (!matches.size) {
      const fallback = await lookupAdminSuffixes(region, country, adminLookup, true, rows => rows.length > 0);
      if (fallback) ({ matches, converted } = fallback);
    }
    const rows = [...matches.values()];
    // If the supplied region names the whole country/territory itself (e.g. region="台湾" in TW or
    // "Mexico" in MX), do not restrict lookups to a subordinate same-name ADM1.
    const wholePolity = rows.some(r => TOP_LEVEL_POLITY_CODES.includes(r[5]));
    const adm1s = rows.filter(r => r[5] === 'ADM1');
    regions.set(cacheKey, { code: !wholePolity && adm1s.length === 1 ? adm1s[0]![6] : undefined, converted: !wholePolity && converted, wholePolity });
  }
  return regions.get(cacheKey);
}

async function isPolityIsland(row: GeoRecord, country: string, lookup: PlaceLookup) {
  const names = [row[1]];
  const stripped = row[1].replace(/\s+(?:Island|Islands|Isle|Isles)$/i, '');
  if (stripped && stripped !== row[1]) names.push(stripped);
  for (const name of names) {
    for (const hit of await lookup(name, country)) {
      if (hit[8] === country && hit[4] === 'A' && TOP_LEVEL_POLITY_CODES.includes(hit[5])) return true;
    }
  }
  return false;
}

async function matchesSubterritoryPolityBase(name: string, country: string, lookup: PlaceLookup) {
  if (!/[岛島省]$/.test(name)) return false;
  const base = name.slice(0, -1);
  if (base.length < 2) return false;
  const group = await lookupNameGroup([base], country, lookup, true, r => r[4] === 'A' && TOP_LEVEL_POLITY_CODES.includes(r[5]));
  return [...group.matches.values()].some(r => r[4] === 'A' && TOP_LEVEL_POLITY_CODES.includes(r[5]));
}

async function resolveSingleCountry(
  query: PlaceQuery,
  region: string,
  lookup: PlaceLookup,
  regions: Map<string, RegionEntry>,
) {
  const matchedRegion = await resolveRegion(region, query.country, lookup, regions);
  const admin1 = matchedRegion?.code;
  let candidates: Map<string, GeoRecord> | undefined;
  const aliasIslands = new Map<string, GeoRecord>();
  let formalCityRows: GeoRecord[] = [];
  let usedHanSpelling = matchedRegion?.converted ?? false;
  let sourceMatchedExactly = false;
  let exactSourceMissing = false;
  let sourceMatches: Map<string, GeoRecord> | undefined;
  const aliasMatchSets: Map<string, GeoRecord>[] = [];
  const uniqueAliases = [...new Set(query.aliases)].filter(a => a !== query.name);
  const aliasGroups = isKoreanCountry(query.country)
    ? groupKoreanAliases(uniqueAliases, normalizePlace, query.kind === 'city')
    : uniqueAliases.map(a => [a]);
  const queryGroups = [[query.name], ...aliasGroups];
  for (let groupIndex = 0; groupIndex < queryGroups.length; groupIndex++) {
    const groupNames = queryGroups[groupIndex]!;
    const isSource = groupIndex === 0;
    const variants = groupNames.flatMap(item => nameVariants(item, query));
    // A model alias may still narrow an exact source name using its own exact
    // spelling. A speculative conversion of that alias should never overturn it.
    const group = await lookupNameGroup(
      variants,
      query.country,
      lookup,
      !sourceMatchedExactly,
      r => compatible(r, query.kind),
      query.kind,
    );
    if (isSource && !group.matches.size) exactSourceMissing = true;
    if (isSource && query.kind === 'admin' && ![...group.matches.values()].some(r => compatible(r, 'admin'))) {
      const fallback = await lookupAdminSuffixes(query.name, query.country, lookup, !sourceMatchedExactly, rows => rows.some(r => compatible(r, 'admin')));
      if (fallback) {
        for (const [id, row] of fallback.matches) group.matches.set(id, row);
        group.converted ||= fallback.converted;
      }
    } else if (isSource && query.kind === 'city' && query.country !== 'CN'
      && ![...group.matches.values()].some(r => r[4] === 'P' && CITY_SEAT_CODE.test(r[5]))) {
      const hasPlainP = [...group.matches.values()].some(r => compatible(r, 'city'));
      const fallback = await lookupCitySuffixes(query.name, query.country, lookup, !sourceMatchedExactly,
        rows => rows.some(r => r[4] === 'P' && (!hasPlainP || CITY_SEAT_CODE.test(r[5]))));
      if (fallback) {
        for (const [id, row] of fallback.matches) group.matches.set(id, row);
        group.converted ||= fallback.converted;
      }
    }
    const { matches, converted } = group;
    if (!matches.size) continue;
    if (isSource) {
      sourceMatchedExactly = !converted;
      sourceMatches = matches;
      if (query.country === 'CN' && variants.length === 2) formalCityRows = group.formalCityRows;
    } else {
      aliasMatchSets.push(matches);
    }
    usedHanSpelling ||= converted;
    // A translation may narrow an ambiguous name, but never broaden or replace an exact match.
    if (!candidates) {
      candidates = matches;
      if (query.kind === 'island') {
        for (const row of matches.values()) if (compatible(row, 'island')) aliasIslands.set(row[0], row);
      }
    } else {
      const next = new Map([...candidates].filter(([id]) => matches.has(id)));
      if (query.kind === 'island' && next.size > 0) {
        for (const row of matches.values()) if (compatible(row, 'island')) aliasIslands.set(row[0], row);
      }
      candidates = next;
    }
  }
  // If an exact source Han spelling matched one feature while its alternate Han spelling
  // holds the feature agreed on by all exact aliases (e.g. GU:关岛 -> A/PCLD vs GU:關島 + "Guam Island"
  // -> T/ISL under kind='unknown'), expand the source spelling with Han fallback under strict uniqueness.
  if (sourceMatchedExactly && sourceMatches && aliasMatchSets.length && candidates && !candidates.size) {
    const altSpellings = new Set(nameVariants(query.name, query).flatMap(v => alternateHanSpellings(normalizePlace(v))));
    if (altSpellings.size) {
      const expanded = new Map(sourceMatches);
      let added = false;
      for (const spelling of altSpellings) {
        for (const row of await lookup(spelling, query.country)) {
          if (row[8] !== query.country || expanded.has(row[0])) continue;
          expanded.set(row[0], row);
          added = true;
        }
      }
      if (added) {
        let next = expanded;
        for (const set of aliasMatchSets) next = new Map([...next].filter(([id]) => set.has(id)));
        if (next.size) {
          candidates = next;
          usedHanSpelling = true;
          if (query.kind === 'island') {
            for (const row of expanded.values()) if (compatible(row, 'island')) aliasIslands.set(row[0], row);
            for (const set of aliasMatchSets) for (const row of set.values()) if (compatible(row, 'island')) aliasIslands.set(row[0], row);
          }
        }
      }
    }
    if (!candidates.size && (query.kind === 'unknown' || query.kind === 'city') && query.country !== 'CN') {
      const fallback = await lookupCitySuffixes(query.name, query.country, lookup, true,
        rows => rows.some(r => compatible(r, 'city') && aliasMatchSets.every(set => set.has(r[0]))));
      if (fallback) {
        let next = new Map(fallback.matches);
        for (const set of aliasMatchSets) next = new Map([...next].filter(([id]) => set.has(id)));
        if (next.size) {
          candidates = next;
          usedHanSpelling ||= fallback.converted;
        }
      }
    }
  }
  // When an unqualified Han name has no exact entry (e.g. GeoNames only lists its 州/省/县 form)
  // and non-settlement alias candidates still disagree, intersect with its formal admin name.
  if (query.kind === 'unknown' && exactSourceMissing && candidates && candidates.size > 1
    && ![...candidates.values()].some(r => r[4] === 'P')) {
    const existing = candidates;
    const fallback = await lookupAdminSuffixes(query.name, query.country, lookup, !usedHanSpelling,
      rows => rows.some(r => existing.has(r[0])));
    if (fallback) {
      candidates = new Map([...existing].filter(([id]) => fallback.matches.has(id)));
      usedHanSpelling ||= fallback.converted;
    }
  }
  // Intersect names before type/region filtering: a recognized but incompatible alias
  // is contradictory evidence, not an absent name that can silently be ignored.
  let rows = [...(candidates?.values() ?? [])].filter(r => compatible(r, query.kind) && (!admin1 || r[6] === admin1)
    && !(query.country === 'CN' && query.kind === 'admin' && /[县縣]$/.test(query.name) && r[5] !== 'ADM3')
    && !((query.country === 'CN' || query.country === 'TW') && query.kind === 'admin' && /省$/.test(query.name) && r[5] !== 'ADM1'));
  if (isKoreanCountry(query.country) && query.kind === 'settlement') {
    const pool = [...(candidates?.values() ?? [])].filter(r => (r[4] === 'P' || isKoreanSettlementFallback(r))
      && (!admin1 || r[6] === admin1));
    rows = selectKoreanSettlementCandidates(pool);
  }
  if (query.kind === 'island' && !rows.length) {
    // GeoNames often attaches Chinese names and administering country codes (cc2) only to an
    // island's territory/polity record (e.g. Guam A/PCLD, Greenland A/PCLD, Wake Atoll A/ADM1,
    // Cuba A/PCLI, Sicily A/ADM1) rather than its physical T/ISL feature. Fall back only when no
    // physical island matched and the intersected candidates uniquely identify one top-level
    // territory or island polity (corroborated by explicit island naming or an intersecting alias's
    // top-level physical T/ISL* record).
    const candidateAdmins = [...(candidates?.values() ?? [])].filter(r => (!admin1 || r[6] === admin1) && r[4] === 'A');
    const collapsed = preferTopLevelPolity(candidateAdmins);
    const hasIslandName = [query.name, ...query.aliases].some(n => EXPLICIT_ISLAND_NAME.test(n));
    const islandPolities = collapsed.filter(r => DEPENDENT_TERRITORY_CODES.includes(r[5]) || ISLAND_POLITY_CODES.includes(r[5]));
    if (islandPolities.length === 1) {
      const polity = islandPolities[0]!;
      const hasPhysicalIslandCorroboration = [...aliasIslands.values()].some(isl => isl[8] === polity[8] && !isl[7]
        && (!admin1 || isl[6] === admin1)
        && (polity[5] === 'ADM1' ? isl[6] === polity[6] : (isl[6] === '00' || isl[6] === '')));
      if (DEPENDENT_TERRITORY_CODES.includes(polity[5])
        || hasIslandName
        || EXPLICIT_ISLAND_NAME.test(polity[1])
        || hasPhysicalIslandCorroboration) {
        rows = [polity];
      }
    }
  } else if (query.kind === 'city' && !rows.length && !NON_CITY_ADMIN_NAME.test(query.name)) {
    // GeoNames sometimes attaches a short Han city name only to the municipality's ADM1/ADM2
    // record while its same-name city seat (PPLC/PPLA/PPLA2) carries only a different script or
    // formal alias (e.g. Yerevan A/ADM1 -> P/PPLC). Bridge only to a unique same-canonical-name
    // seat inside that exact jurisdiction that also satisfies every exact alias constraint.
    const candidateAdmins = [...(candidates?.values() ?? [])].filter(r => (!admin1 || r[6] === admin1)
      && r[4] === 'A' && (r[5] === 'ADM1' || r[5] === 'ADM2'));
    if (candidateAdmins.length === 1) {
      const admin = candidateAdmins[0]!;
      const hasCode = admin[5] === 'ADM1' ? Boolean(admin[6]) : Boolean(admin[6] && admin[7]);
      if (hasCode) {
        const adminBase = isKoreanCountry(query.country) && admin[5] === 'ADM2'
          ? admin[1].replace(/[-\s]+(?:si|gun|do|dong|eup|myeon)$/i, '')
          : admin[1];
        const canonical = normalizePlace(adminBase);
        const bridgeNames = adminBase !== admin[1] ? [admin[1], adminBase] : [admin[1]];
        const seenBridge = new Map<string, GeoRecord>();
        for (const name of bridgeNames) {
          for (const row of await lookup(name, query.country)) seenBridge.set(row[0], row);
        }
        const bridged = [...seenBridge.values()].filter(s => s[8] === admin[8] && s[4] === 'P'
          && normalizePlace(s[1]) === canonical
          && (admin[5] === 'ADM1'
            ? (s[6] === admin[6] && (s[5] === 'PPLC' || s[5] === 'PPLA'))
            : (s[6] === admin[6] && (s[7] === admin[7]
              ? s[5] === 'PPLA2'
              : (isKoreanCountry(query.country) && !s[7] && distance([admin[2], admin[3]], [s[2], s[3]]) <= 25))))
          && aliasMatchSets.every(set => set.has(s[0])));
        if (bridged.length === 1) rows = bridged;
      }
    }
  }
  const allowPolityCollapse = (query.kind === 'admin' || query.kind === 'unknown')
    && !SUBNATIONAL_ADMIN_NAME.test(query.name)
    && ![query.name, ...query.aliases].some(n => SUBNATIONAL_ADMIN_ALIAS.test(n));
  if (allowPolityCollapse) rows = preferTopLevelPolity(rows);
  rows = collapseKoreanLocalDuplicates(rows, query);
  // A script fallback needs a unique candidate supported by aliases, type and any
  // supplied province. Administrative prominence and nearby pins cannot break its ties.
  if (usedHanSpelling && (rows.length > 1 || (region && !admin1 && !matchedRegion?.wholePolity))) rows = [];
  // Only an explicitly identified city may prefer an administrative seat over
  // same-name villages. Peer seats remain ambiguous; population never breaks ties.
  if (query.kind === 'city') {
    // Some real Chinese cities have only PPL, just like same-name villages.
    // A formal 市 alias plus a unique ADM2 with matching jurisdiction codes
    // can identify one such city, but never override alias/region constraints
    // or rank competing administrative seats.
    if (query.country === 'CN' && rows.length > 1 && rows.every(r => r[5] === 'PPL')) {
      const municipalities = formalCityRows.filter(r => r[5] === 'ADM2' && r[6] && r[7] && (!admin1 || r[6] === admin1));
      if (municipalities.length === 1) {
        const municipality = municipalities[0]!;
        const formalIds = new Set(formalCityRows.filter(r => r[4] === 'P').map(r => r[0]));
        const cities = rows.filter(r => formalIds.has(r[0]) && r[6] === municipality[6] && r[7] === municipality[7]);
        if (cities.length === 1) rows = cities;
      }
    }
    const seats = rows.filter(r => /^(PPLC|PPLA[2-5]?)$/.test(r[5]));
    if (seats.length) rows = seats;
    // For an explicit Chinese city, distinguish municipal/prefecture seats
    // from same-name county/township seats. Province/alias constraints already
    // apply; competing cities stay ambiguous, and lower seats remain usable
    // when there is no matching city (including county-level cities).
    if (query.country === 'CN') {
      const cities = rows.filter(r => /^(PPLC|PPLA|PPLA2)$/.test(r[5]));
      if (cities.length) rows = cities;
    }
    // A municipality and its nearby district seat can share the city's alias.
    // Prefer the parent only with matching jurisdiction codes and proximity;
    // unrelated cities, peers, and missing hierarchy evidence remain ambiguous.
    const parents = rows.filter(r => r[5] === 'PPLA2' && r[6] && r[7]);
    const parent = parents.length === 1 ? parents[0]! : undefined;
    if (parent && rows.every(r => r[0] === parent[0] || (
      /^PPLA[3-5]$/.test(r[5]) && r[8] === parent[8] && r[6] === parent[6] && r[7] === parent[7]
      && distance([parent[2], parent[3]], [r[2], r[3]]) <= 25
    ))) rows = [parent];
  } else if (query.kind === 'admin' && rows.length > 1 && !/[县縣区區市郡]$/.test(query.name)
    && ![query.name, ...query.aliases].some(n => /\b(?:county|district|parish|borough|prefecture|city)\b/i.test(n))) {
    // A first-level state/province and its subordinate county/district can share an unqualified name.
    // Prefer the ADM1 only when every remaining candidate is a subordinate division inside it with a distinct canonical name.
    const parents = rows.filter(r => r[5] === 'ADM1' && r[6]);
    const parent = parents.length === 1 ? parents[0]! : undefined;
    if (parent && rows.every(r => r[0] === parent[0] || (
      /^ADM[2-5]$/.test(r[5]) && r[8] === parent[8] && r[6] === parent[6]
      && normalizePlace(r[1]) !== normalizePlace(parent[1])
    ))) rows = [parent];
  } else if (query.kind === 'harbor_bay') {
    // Natural/hydrographic harbor & bay features take precedence over artificial port facilities (S/PRT, L/PRT)
    // when both match the same place query.
    const hydro = rows.filter(r => r[4] === 'H');
    if (hydro.length) rows = hydro;
  }
  return { rows, admin1, wholePolity: matchedRegion?.wholePolity ?? false, exactSourceMissing };
}

const keepsKoreanFallbackCompetitor = (rows: GeoRecord[], d: number, bestD: number) =>
  rows.every(r => r[4] === 'P') || (rows.some(r => r[4] === 'A') ? d <= 40 : d <= Math.max(50, bestD + 15));

/** Name/type/region constraints precede proximity. Never invent a coordinate. */
export async function resolveTextPlaces(queries: PlaceQuery[], region: string, lookup: PlaceLookup) {
  const places: TextAtlasPlace[] = [], unresolved: string[] = [];
  const regions = new Map<string, RegionEntry>();
  const deferred: { query: PlaceQuery; rows: GeoRecord[] }[] = [];
  const add = (query: PlaceQuery, r: GeoRecord) => {
    if (places.some(p => p.id === `geonames:${r[0]}`)) return;
    places.push({ id: `geonames:${r[0]}`, name: query.name, modernName: r[1], coordinates: [r[2], r[3]], imagePoint: null,
      source: 'GeoNames', sourceUrl: `https://www.geonames.org/${r[0]}/`, featureCode: r[5], countryCode: r[8],
      historicalAlias: r[9].length > 0 && r[9].every(a => a[1]),
    });
  };
  for (const query of queries) {
    if (query.kind === 'geo_line' || !/^[A-Z]{2}$/.test(query.country)) {
      const line = parseGeoLine(query.name, query.aliases);
      if (line) {
        if (!places.some(p => p.id === line.id)) {
          places.push({
            id: line.id,
            name: query.name,
            modernName: line.modernName,
            coordinates: line.defaultCoordinates,
            imagePoint: null,
            source: 'Geographic Grid',
            featureCode: line.axis === 'lat' ? 'LAT' : 'LON',
            line: {
              axis: line.axis,
              degree: line.degree,
              ...(line.defaultFocusSpan ? { focusSpan: line.defaultFocusSpan } : {}),
            },
            ...(line.anchorCountries ? { anchorCountries: line.anchorCountries } : {}),
          });
        }
        continue;
      }
      if (query.kind === 'geo_line') {
        unresolved.push(query.name);
        continue;
      }
    }
    const effectiveRegion = query.region?.trim() || region;
    const primary = await resolveSingleCountry(query, effectiveRegion, lookup, regions);
    let { rows } = primary;
    const subterritories = ISO_SUBTERRITORY_CODES[query.country];
    if (rows.length !== 1 && subterritories && !primary.admin1
      && (rows.length === 0 || primary.exactSourceMissing)
      && (query.kind === 'admin' || query.kind === 'island' || query.kind === 'city' || query.kind === 'unknown')
      && (!/[县縣区區镇鎮村乡鄉郡]$/.test(query.name) || /(?:特别行政区|特別行政區)$/.test(query.name))) {
      const subHits: GeoRecord[] = [];
      for (const sub of subterritories) {
        const subRes = await resolveSingleCountry({ ...query, country: sub }, effectiveRegion, lookup, regions);
        if (subRes.rows.length !== 1) continue;
        if (effectiveRegion && !subRes.admin1 && !subRes.wholePolity) continue;
        const row = subRes.rows[0]!;
        const isTopPolity = row[4] === 'A' && TOP_LEVEL_POLITY_CODES.includes(row[5]);
        const isCapital = query.kind === 'city' && row[4] === 'P' && row[5] === 'PPLC';
        const isPrimaryIsland = (query.kind === 'island' || query.kind === 'unknown')
          && row[4] === 'T' && ISLAND_CODES.includes(row[5]) && !row[7] && (row[6] === '00' || row[6] === '')
          && await isPolityIsland(row, sub, lookup);
        if (!isTopPolity && !isCapital && !isPrimaryIsland) continue;
        if (!subRes.exactSourceMissing || await matchesSubterritoryPolityBase(query.name, sub, lookup)) {
          subHits.push(row);
        }
      }
      if (subHits.length === 1) rows = subHits;
    }
    if (rows.length === 1) add(query, rows[0]!);
    else deferred.push({ query, rows });
  }
  // First-pass unambiguous matches in the same country anchor nearby deferred candidates.
  const resolvedDeferred = new Set<number>();
  const resolveAnchored = (anchors: TextAtlasPlace[]) => {
    for (let i = 0; i < deferred.length; i++) {
      if (resolvedDeferred.has(i)) continue;
      const { query, rows } = deferred[i]!;
      const nearby = anchors.filter(p => p.countryCode === query.country);
      const localized = nearby.filter(p => p.featureCode !== 'STM' && p.featureCode !== 'STMS');
      const effectiveAnchors = localized.length ? localized : nearby;
      const ranked = effectiveAnchors.length
        ? rows.map(r => ({ r, d: Math.min(...effectiveAnchors.map(a => distance(a.coordinates, [r[2], r[3]]))) })).sort((a, b) => a.d - b.d)
        : [];
      const nearest = ranked[0];
      const clearMargin = Boolean(nearest && nearest.d <= 50 && ranked[1] && ranked[1].d - nearest.d >= 25);
      // Ignore distant ADM3/4 or LCTY fallbacks when a real P settlement matches cleanly.
      const clearKoreanPrimaryP = Boolean(
        isKoreanCountry(query.country) && nearest && nearest.d <= 50 && nearest.r[4] === 'P' && (() => {
          const filtered = ranked.filter(x => keepsKoreanFallbackCompetitor([x.r], x.d, nearest.d));
          return filtered.length > 0 && (!filtered[1] || filtered[1].d - filtered[0]!.d >= 25);
        })(),
      );
      // In KP/KR, a settlement lying right beside a localized anchor (<= 10 km) beats a homonym in another county >= 20 km and >= 3x farther away.
      const clearKoreanMicroPerimeter = Boolean(isKoreanCountry(query.country) && nearest && nearest.d <= 10 && ranked[1]
        && ranked[1].d >= Math.max(20, nearest.d * 3) && nearest.r[7] && ranked[1].r[7] && nearest.r[7] !== ranked[1].r[7]);
      if (nearest && (clearMargin || clearKoreanPrimaryP || clearKoreanMicroPerimeter)) {
        add(query, nearest.r);
        resolvedDeferred.add(i);
      }
    }
  };
  resolveAnchored([...places]);

  // When no singleton anchor exists, resolve mutually co-located homonymous pairs in the same
  // country if one candidate pair sits <= 40 km apart and every alternative pair is >= 25 km farther.
  const remaining = deferred.map((entry, idx) => ({ ...entry, idx }))
    .filter(e => !resolvedDeferred.has(e.idx) && e.rows.length >= 2);
  const mutualChoices = new Map<number, Map<string, GeoRecord>>();
  const pairs: [number, number, GeoRecord, GeoRecord][] = [];
  for (let i = 0; i < remaining.length; i++) {
    for (let j = i + 1; j < remaining.length; j++) {
      const a = remaining[i]!, b = remaining[j]!;
      if (a.query.country !== b.query.country) continue;
      const evaluated: { ra: GeoRecord; rb: GeoRecord; d: number }[] = [];
      for (const ra of a.rows) {
        for (const rb of b.rows) {
          if (ra[0] !== rb[0]) evaluated.push({ ra, rb, d: distance([ra[2], ra[3]], [rb[2], rb[3]]) });
        }
      }
      evaluated.sort((x, y) => x.d - y.d);
      const best = evaluated[0], second = evaluated[1];
      let accepted = Boolean(best && best.d <= 40 && (!second || second.d - best.d >= 25));
      if (!accepted && best && best.d <= 40 && isKoreanCountry(a.query.country)
        && best.ra[4] === 'P' && best.rb[4] === 'P') {
        const primaryPairs = evaluated.filter(p => keepsKoreanFallbackCompetitor([p.ra, p.rb], p.d, best.d));
        accepted = primaryPairs.length > 0 && (!primaryPairs[1] || primaryPairs[1].d - primaryPairs[0]!.d >= 25);
      }
      if (accepted && best) {
        pairs.push([a.idx, b.idx, best.ra, best.rb]);
        if (!mutualChoices.has(a.idx)) mutualChoices.set(a.idx, new Map());
        if (!mutualChoices.has(b.idx)) mutualChoices.set(b.idx, new Map());
        mutualChoices.get(a.idx)!.set(best.ra[0], best.ra);
        mutualChoices.get(b.idx)!.set(best.rb[0], best.rb);
      }
    }
  }
  let promotedMutual = false;
  for (const [idxA, idxB, rowA, rowB] of pairs) {
    if (mutualChoices.get(idxA)?.size !== 1 || mutualChoices.get(idxB)?.size !== 1) continue;
    if (!resolvedDeferred.has(idxA)) { add(deferred[idxA]!.query, rowA); resolvedDeferred.add(idxA); promotedMutual = true; }
    if (!resolvedDeferred.has(idxB)) { add(deferred[idxB]!.query, rowB); resolvedDeferred.add(idxB); promotedMutual = true; }
  }
  if (promotedMutual) resolveAnchored([...places]);

  for (let i = 0; i < deferred.length; i++) {
    if (!resolvedDeferred.has(i)) unresolved.push(deferred[i]!.query.name);
  }
  const framed = frameTextAtlasPlaces(places);
  return { places: framed.places, unresolved: [...new Set(unresolved)] };
}
