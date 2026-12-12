import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, buildEpub, makeEnv, mockFetch, resetDb } from './helpers';
import * as geo from '../src/atlas/textGazetteer';
import manifest from '../src/atlas/data/text-gazetteer.json';
import anyangFixtureRaw from './fixtures/anyang-geonames.json';
import kaifengFixtureRaw from './fixtures/kaifeng-geonames.json';
import hanFixtureRaw from './fixtures/han-geonames.json';
import koreanFixtureRaw from './fixtures/korean-geonames.json';
import * as korean from '../src/atlas/koreanPlace';
import { atlasPrefix } from '../src/atlas/cache';
import { parseTextPlacesResponse, textMapExtent } from '../src/atlas/textRecognition';
import { parseGeoLine, textMayContainGeoLine } from '../src/atlas/geoLine';
import { gzipSync, strToU8 } from 'fflate';
import { sha256Hex } from '../src/lib/util';
import { excludeTextPlaces, mergeTextMaps, type TextAtlasResult } from '../../shared/textAtlas';

beforeEach(resetDb);
let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; vi.restoreAllMocks(); });
const pass: geo.GeoRecord = ['1798648', '平型关', 113.93333, 39.33333, 'T', 'PASS', '24', '', 'CN', []];
const village: geo.GeoRecord = ['1798647', '平型关', 113.90339, 39.30786, 'P', 'PPL', '24', '', 'CN', []];
const query: geo.PlaceQuery = { name: '平型关', aliases: [], kind: 'pass', country: 'CN' };
const wutai: geo.GeoRecord = ['1790956', 'Wutaishan', 113.56261, 39.08262, 'T', 'MTS', '24', '', 'CN', []];
const qinghaiWutai: geo.GeoRecord = ['7407572', 'Wutai Shan', 102.72633, 35.67621, 'T', 'MT', '06', '6302', 'CN', []];
const shanxi: geo.GeoRecord = ['1795912', 'Shanxi', 112.25, 37.66667, 'A', 'ADM1', '24', '', 'CN', []];
// Actual CN:邯郸 rows from the published, hash-verified GeoNames pack.
const handanRows: geo.GeoRecord[] = [
  ['1808960', 'Hanshan Qu', 114.53333, 36.55, 'A', 'ADM3', '10', '1304', 'CN', [['zh', false, '', '']]],
  ['1808961', 'Handan Shi', 114.55, 36.56667, 'A', 'ADM2', '10', '1304', 'CN', [['zh', false, '', '']]],
  ['1808963', 'Handan', 114.48764, 36.60999, 'P', 'PPLA2', '10', '1304', 'CN', [['zh', false, '', '']]],
  ['1812147', 'Hanshan', 114.53333, 36.56667, 'P', 'PPLA3', '10', '1304', 'CN', [['zh', false, '', '']]],
];
// Actual CN:安阳/anyang/安阳市 rows from the hash-verified published packs.
const kaifengRows = kaifengFixtureRaw as unknown as Record<string, geo.GeoRecord[]>;
const anyangRows = anyangFixtureRaw as unknown as Record<string, geo.GeoRecord[]>;
// GeoNames records and alias metadata from the same source snapshot as the published index.
const hanRows = hanFixtureRaw as unknown as Record<string, geo.GeoRecord[]>;
const lookupHan = async (name: string, country: string) => hanRows[`${country}:${geo.normalizePlace(name)}`] ?? [];
const koreanRows = koreanFixtureRaw as unknown as Record<string, geo.GeoRecord[]>;
const lookupKorean = async (name: string, country: string) => koreanRows[`${country}:${geo.normalizePlace(name)}`] ?? [];
const hanoi: geo.PlaceQuery = { name: '河内', aliases: [], kind: 'city', country: 'VN' };
// Actual US:夏威夷州 / US:hawaii / US:hawaiianislands / UM:midway / JP:冲绳县 rows from the published GeoNames packs.
const hawaiiIndex: Record<string, geo.GeoRecord[]> = {
  'US:夏威夷州': [['5855797', 'Hawaii', -156.38612, 20.78785, 'A', 'ADM1', 'HI', '', 'US', [['zh', false, '', '']]]],
  'US:hawaii': [
    ['5853336', 'Puʻumakani', -156.88603, 20.77798, 'T', 'MT', 'HI', '009', 'US', []],
    ['5855765', 'Hawaii County', -155.52289, 19.6024, 'A', 'ADM2', 'HI', '001', 'US', [['en', false, '', '']]],
    ['5855797', 'Hawaii', -156.38612, 20.78785, 'A', 'ADM1', 'HI', '', 'US', [['en', false, '', '']]],
    ['5855799', 'Island of Hawai‘i', -155.66494, 19.54814, 'T', 'ISL', 'HI', '001', 'US', [['de', false, '', '']]],
    ['6463769', 'hawaii', -80.1198, 25.8602, 'S', 'HTL', 'FL', '', 'US', []],
  ],
  'US:hawaiianislands': [['5855811', 'Hawaiian Islands', -157.00974, 21.13446, 'T', 'ISLS', 'HI', '009', 'US', [['en', false, '', '']]]],
};
const lookupHawaii = async (name: string, country: string) => hawaiiIndex[`${country}:${geo.normalizePlace(name)}`] ?? [];
const harborIndex: Record<string, geo.GeoRecord[]> = {
  ...hawaiiIndex,
  'US:pearlharbor': [
    ['4648542', 'Pearl Harbor', -87.8, 36.2, 'H', 'BAY', 'TN', '', 'US', []],
    ['5556294', 'Pearl Harbor', -131.6, 55.3, 'H', 'BAY', 'AK', '', 'US', []],
    ['5852289', 'Pearl Harbor', -157.96962, 21.3527, 'H', 'BAY', 'HI', '003', 'US', [['en', false, '', '']]],
    ['10057006', 'Pearl Harbor', -157.97739, 21.34475, 'P', 'PPL', 'HI', '003', 'US', []],
  ],
  'US:honolulu': [['5856195', 'Honolulu', -157.85833, 21.30694, 'P', 'PPLA', 'HI', '003', 'US', []]],
  'US:bostonharbor': [
    ['4930983', 'Boston Harbor', -70.95, 42.34, 'H', 'BAY', 'MA', '', 'US', []],
    ['4930991', 'Boston Inner Harbor', -71.03, 42.35, 'H', 'CHN', 'MA', '', 'US', []],
  ],
  'CU:guantanamobay': [
    ['3557688', 'Guantanamo Bay', -75.15, 19.95, 'H', 'BAY', '10', '', 'CU', []],
    ['7117116', 'Guantanamo Bay', -75.1, 19.9, 'S', 'PRN', '10', '', 'CU', []],
    ['13527055', 'Guantanamo Bay Naval Station', -75.14, 19.91, 'P', 'PPL', '10', '', 'CU', []],
  ],
  'JP:tokyobay': [['1850143', 'Tōkyō Wan', 139.8, 35.5, 'H', 'BAY', '', '', 'JP', []]],
  'US:sanfranciscobay': [['5391961', 'San Francisco Bay', -122.3, 37.7, 'H', 'BAY', 'CA', '', 'US', []]],
  'GB:scapaflow': [['2638425', 'Scapa Flow', -3.05, 58.9, 'H', 'SD', 'SCT', '', 'GB', []]],
  'IR:persiangulf': [['6915989', 'Persian Gulf', 51.5, 26.5, 'H', 'GULF', '', '', 'IR', []]],
  'US:portoflosangeles': [['5384364', 'Port of Los Angeles', -118.27, 33.74, 'H', 'HBR', 'CA', '', 'US', []]],
  'NL:portofrotterdam': [['12196376', 'Port of Rotterdam', 4.3, 51.9, 'H', 'HBR', '', '', 'NL', []]],
  'AU:悉尼港': [['2162486', 'Port Jackson', 151.24, -33.85, 'H', 'HBR', '02', '', 'AU', [['zh', false, '', '']]]],
  'AU:sydneyharbour': [['2147710', 'Sydney Harbour', 151.23, -33.85, 'H', 'HBRX', '02', '', 'AU', []]],
};
const lookupHarbors = async (name: string, country: string) => harborIndex[`${country}:${geo.normalizePlace(name)}`] ?? [];
// Actual GeoNames rows from the published snapshot for Guam, Wake, Greenland, Iceland, Puerto Rico, Marshall/Solomon/Falkland Islands, Sicily, and Bali.
const islandTerritoryIndex: Record<string, geo.GeoRecord[]> = {
  'GU:关岛': [['4043988', 'Guam', 144.81834, 13.47861, 'A', 'PCLD', '00', '', 'GU', [['zh', false, '', '']]]],
  'GU:關島': [
    ['4043542', 'Guam Island', 144.75311, 13.43103, 'T', 'ISL', '00', '', 'GU', [['zh', false, '', '']]],
    ['4043988', 'Guam', 144.81834, 13.47861, 'A', 'PCLD', '00', '', 'GU', [['zh-Hant', false, '', '']]],
  ],
  'GU:guam': [
    ['4043542', 'Guam Island', 144.75311, 13.43103, 'T', 'ISL', '00', '', 'GU', [['en', false, '', '']]],
    ['4043988', 'Guam', 144.81834, 13.47861, 'A', 'PCLD', '00', '', 'GU', [['en', false, '', '']]],
    ['4043999', 'Antonio B. Won Pat International Airport', 144.79772, 13.48299, 'S', 'AIRP', 'BA', '', 'GU', []],
  ],
  'GU:guamisland': [['4043542', 'Guam Island', 144.75311, 13.43103, 'T', 'ISL', '00', '', 'GU', []]],
  'US:关岛': [['4043988', 'Guam', 144.81834, 13.47861, 'A', 'PCLD', '00', '', 'US', [['zh', false, '', '']]]],
  'US:關島': [['4043988', 'Guam', 144.81834, 13.47861, 'A', 'PCLD', '00', '', 'US', [['zh-Hant', false, '', '']]]],
  'US:guam': [
    ['4043988', 'Guam', 144.81834, 13.47861, 'A', 'PCLD', '00', '', 'US', [['en', false, '', '']]],
    ['4389020', 'Guam', -89.8237, 36.902, 'P', 'PPL', 'MO', '207', 'US', [['en', false, '', '']]],
  ],
  'US:california': [['5332921', 'California', -119.75126, 37.25022, 'A', 'ADM1', 'CA', '', 'US', []]],
  'UM:威克島': [['4041685', 'Wake Atoll', 166.64828, 19.28012, 'A', 'ADM1', '450', '', 'UM', [['zh', false, '', '']]]],
  'UM:wakeisland': [
    ['4041684', 'Wake Island', 166.62393, 19.29911, 'T', 'ATOL', '450', '', 'UM', []],
    ['4041685', 'Wake Atoll', 166.64828, 19.28012, 'A', 'ADM1', '450', '', 'UM', [['en', false, '', '']]],
    ['7576578', 'Wake Island', 166.64623, 19.28002, 'T', 'ISL', '450', '', 'UM', []],
  ],
  'US:威克島': [['4041685', 'Wake Atoll', 166.64828, 19.28012, 'A', 'ADM1', '450', '', 'US', [['zh', false, '', '']]]],
  'US:wakeisland': [['4041685', 'Wake Atoll', 166.64828, 19.28012, 'A', 'ADM1', '450', '', 'US', [['en', false, '', '']]]],
  'GL:格陵兰': [['3425505', 'Greenland', -40.0, 72.0, 'A', 'PCLD', '00', '', 'GL', [['zh', false, '', '']]]],
  'GL:greenland': [
    ['3422723', 'Greenland', -40.0, 72.0, 'T', 'ISL', '00', '', 'GL', [['en', false, '', '']]],
    ['3425505', 'Greenland', -40.0, 72.0, 'A', 'PCLD', '00', '', 'GL', [['en', false, '', '']]],
  ],
  'DK:格陵兰': [['3425505', 'Greenland', -40.0, 72.0, 'A', 'PCLD', '00', '', 'DK', [['zh', false, '', '']]]],
  'DK:greenland': [['3425505', 'Greenland', -40.0, 72.0, 'A', 'PCLD', '00', '', 'DK', [['en', false, '', '']]]],
  'IS:冰岛': [['2629691', 'Iceland', -18.0, 65.0, 'A', 'PCLI', '00', '', 'IS', [['zh', false, '', '']]]],
  'IS:iceland': [
    ['2629691', 'Iceland', -18.0, 65.0, 'A', 'PCLI', '00', '', 'IS', [['en', false, '', '']]],
    ['12509704', 'Iceland', -18.30118, 64.87586, 'T', 'ISL', '00', '', 'IS', []],
  ],
  'MH:马绍尔群岛': [['2080185', 'Republic of the Marshall Islands', 171.236, 7.113, 'A', 'PCLF', '00', '', 'MH', [['zh', false, '', '']]]],
  'MH:marshallislands': [
    ['2080185', 'Republic of the Marshall Islands', 171.236, 7.113, 'A', 'PCLF', '00', '', 'MH', [['en', false, '', '']]],
    ['2080186', 'Marshall Islands', 171.252, 7.113, 'T', 'ISLS', '00', '', 'MH', [['en', false, '', '']]],
  ],
  'US:马绍尔群岛': [['2080185', 'Republic of the Marshall Islands', 171.236, 7.113, 'A', 'PCLF', '00', '', 'US', [['zh', false, '', '']]]],
  'SB:所罗门群岛': [['2103350', 'Solomon Islands', 159.0, -8.0, 'A', 'PCLI', '00', '', 'SB', [['zh', false, '', '']]]],
  'FK:福克兰群岛': [['3474414', 'Falkland Islands', -59.16667, -51.75, 'A', 'PCLD', '00', '', 'FK', [['zh', false, '', '']]]],
  'GB:福克兰群岛': [['3474414', 'Falkland Islands', -59.16667, -51.75, 'A', 'PCLD', '00', '', 'GB', [['zh', false, '', '']]]],
  'PR:波多黎各': [
    ['4566966', 'Puerto Rico', -66.49989, 18.24829, 'A', 'PCLD', '00', '', 'PR', [['zh', false, '', '']]],
    ['4566967', 'Puerto Rico', -66.50101, 18.2494, 'T', 'ISL', '', '', 'PR', [['zh', false, '', '']]],
  ],
  'US:波多黎各': [['4566966', 'Puerto Rico', -66.49989, 18.24829, 'A', 'PCLD', '00', '', 'US', [['zh', false, '', '']]]],
  'IT:西西里岛': [['2523119', 'Sicilia', 14.25, 37.75, 'A', 'ADM1', '15', '', 'IT', [['zh', false, '', '']]]],
  'IT:sicily': [
    ['2523118', 'Sicily', 13.93457, 37.62304, 'T', 'ISL', '15', '', 'IT', [['en', false, '', '']]],
    ['2523119', 'Sicilia', 14.25, 37.75, 'A', 'ADM1', '15', '', 'IT', [['en', false, '', '']]],
  ],
  'ID:巴厘岛': [['1650535', 'Provinsi Bali', 115.0, -8.5, 'A', 'ADM1', '02', '', 'ID', [['zh', false, '', '']]]],
  'ID:bali': [
    ['1650534', 'Bali', 115.0, -8.33333, 'T', 'ISL', '02', '', 'ID', [['en', false, '', '']]],
    ['1650535', 'Provinsi Bali', 115.0, -8.5, 'A', 'ADM1', '02', '', 'ID', [['en', false, '', '']]],
  ],
};
const lookupIslandTerritories = async (name: string, country: string) => islandTerritoryIndex[`${country}:${geo.normalizePlace(name)}`] ?? [];
// Actual GeoNames rows from the published snapshot for Taiwan, HK, Macau, Cuba, Sicily, Tasmania, Mexico, Luxembourg, Martinique, and Norway.
const polityAndTaiwanIndex: Record<string, geo.GeoRecord[]> = {
  'TW:台湾': [
    ['1668284', 'Taiwan', 121.0, 24.0, 'A', 'PCLI', '00', '', 'TW', [['zh', false, '', '']]],
    ['7280291', 'Taiwan', 120.70541, 24.15114, 'A', 'ADM1', '04', '', 'TW', [['ja', false, '', '']]],
  ],
  'TW:台灣': [
    ['1668284', 'Taiwan', 121.0, 24.0, 'A', 'PCLI', '00', '', 'TW', [['zh-Hant', false, '', '']]],
    ['7280291', 'Taiwan', 120.70541, 24.15114, 'A', 'ADM1', '04', '', 'TW', [['zh-TW', false, '', '']]],
  ],
  'TW:臺灣': [['1668285', 'Taiwan', 120.96614, 23.83847, 'T', 'ISL', '00', '', 'TW', [['zh', false, '', '']]]],
  'TW:臺灣省': [['1665148', 'New Taipei City', 121.58175, 24.94702, 'A', 'ADM2', '03', 'TPQ', 'TW', [['zh', false, '', '']]]],
  'TW:taiwan': [
    ['1665148', 'New Taipei City', 121.58175, 24.94702, 'A', 'ADM2', '03', 'TPQ', 'TW', []],
    ['1668284', 'Taiwan', 121.0, 24.0, 'A', 'PCLI', '00', '', 'TW', [['en', false, '', '']]],
    ['1668285', 'Taiwan', 120.96614, 23.83847, 'T', 'ISL', '00', '', 'TW', [['en', false, '', '']]],
    ['1668651', 'Dawan', 120.18722, 23.20917, 'P', 'PPL', '04', 'TNN', 'TW', []],
    ['7280291', 'Taiwan', 120.70541, 24.15114, 'A', 'ADM1', '04', '', 'TW', [['en', false, '', '']]],
  ],
  'TW:台北': [['1668341', 'Taipei', 121.52639, 25.05306, 'P', 'PPLC', '04', 'TPE', 'TW', [['zh', false, '', '']]]],
  'TW:taipei': [['1668341', 'Taipei', 121.52639, 25.05306, 'P', 'PPLC', '04', 'TPE', 'TW', [['en', false, '', '']]]],
  'TW:高雄': [['1673820', 'Kaohsiung', 120.31333, 22.61626, 'P', 'PPLA', '02', 'KHH', 'TW', [['zh', false, '', '']]]],
  'TW:kaohsiung': [['1673820', 'Kaohsiung', 120.31333, 22.61626, 'P', 'PPLA', '02', 'KHH', 'TW', [['en', false, '', '']]]],
  'TW:臺中港': [['1668395', 'Taizhong Gang', 120.5175, 24.28278, 'H', 'HBR', '04', '', 'TW', [['zh', false, '', '']]]],
  'CN:taiwan': [
    ['1548994', 'Taiwan', 118.76384, 32.32812, 'P', 'PPL', '04', '3201', 'CN', []],
    ['1813416', 'Dawan', 111.62993, 22.82107, 'P', 'PPLA4', '30', '4453', 'CN', []],
  ],
  'CN:taipei': [['1793705', 'Taibei', 120.4, 32.5, 'P', 'PPL', '04', '', 'CN', []], ['1932713', 'Daibei', 119.3, 26.1, 'P', 'PPL', '07', '', 'CN', []]],
  'CN:香港': [['1819730', 'Hong Kong Special Administrative Region', 114.16667, 22.25, 'A', 'PCLS', '00', '', 'CN', [['zh', false, '', '']]]],
  'CN:hongkong': [['1819730', 'Hong Kong Special Administrative Region', 114.16667, 22.25, 'A', 'PCLS', '00', '', 'CN', [['en', false, '', '']]]],
  'CN:澳门': [['1821275', 'Macau Special Administrative Region', 113.55972, 22.15778, 'A', 'PCLS', '00', '', 'CN', [['zh', false, '', '']]]],
  'CN:macau': [['1821275', 'Macau Special Administrative Region', 113.55972, 22.15778, 'A', 'PCLS', '00', '', 'CN', [['en', false, '', '']]]],
  'CN:macao': [['1801600', 'Macao', 117.10056, 31.31083, 'P', 'PPL', '01', '3401', 'CN', []], ['6412372', 'Macao', 111.05025, 25.17766, 'P', 'PPL', '11', '4311', 'CN', []]],
  'CN:四川': [['1794299', 'Sichuan', 102.5, 30.5, 'A', 'ADM1', '32', '', 'CN', [['zh', false, '', '']]]],
  'HK:香港': [
    ['1819729', 'Hong Kong', 114.17469, 22.27832, 'P', 'PPLC', '', '', 'HK', [['zh', false, '', '']]],
    ['1819730', 'Hong Kong Special Administrative Region', 114.16667, 22.25, 'A', 'PCLS', '00', '', 'HK', [['zh', false, '', '']]],
  ],
  'HK:香港島': [['1819727', 'Hong Kong Island', 114.17885, 22.26686, 'T', 'ISL', '00', '', 'HK', [['zh', false, '', '']]]],
  'HK:hongkong': [
    ['1819727', 'Hong Kong Island', 114.17885, 22.26686, 'T', 'ISL', '00', '', 'HK', [['en', false, '', '']]],
    ['1819729', 'Hong Kong', 114.17469, 22.27832, 'P', 'PPLC', '', '', 'HK', [['en', false, '', '']]],
    ['1819730', 'Hong Kong Special Administrative Region', 114.16667, 22.25, 'A', 'PCLS', '00', '', 'HK', [['en', false, '', '']]],
  ],
  'HK:hongkongisland': [['1819727', 'Hong Kong Island', 114.17885, 22.26686, 'T', 'ISL', '00', '', 'HK', [['en', false, '', '']]]],
  'HK:大利': [['1818707', 'Tai Lei', 114.03304, 22.28942, 'T', 'ISL', '00', '', 'HK', [['zh', false, '', '']]]],
  'MO:澳门': [
    ['1821274', 'Macau', 113.54611, 22.20056, 'P', 'PPLC', '02', '', 'MO', [['zh', false, '', '']]],
    ['1821275', 'Macau Special Administrative Region', 113.55972, 22.15778, 'A', 'PCLS', '00', '', 'MO', [['zh', false, '', '']]],
  ],
  'MO:macau': [
    ['1821273', 'Concelho de Macau', 113.54694, 22.20028, 'A', 'ADM1H', '02', '', 'MO', [['en', false, '', '']]],
    ['1821274', 'Macau', 113.54611, 22.20056, 'P', 'PPLC', '02', '', 'MO', [['en', false, '', '']]],
    ['1821275', 'Macau Special Administrative Region', 113.55972, 22.15778, 'A', 'PCLS', '00', '', 'MO', [['en', false, '', '']]],
  ],
  'MO:macao': [
    ['1821274', 'Macau', 113.54611, 22.20056, 'P', 'PPLC', '02', '', 'MO', [['en', false, '', '']]],
    ['1821275', 'Macau Special Administrative Region', 113.55972, 22.15778, 'A', 'PCLS', '00', '', 'MO', [['en', false, '', '']]],
  ],
  'CU:古巴': [['3562981', 'Republic of Cuba', -79.5, 22.0, 'A', 'PCLI', '00', '', 'CU', [['zh', false, '', '']]]],
  'CU:cuba': [
    ['3562981', 'Republic of Cuba', -79.5, 22.0, 'A', 'PCLI', '00', '', 'CU', [['en', false, '', '']]],
    ['3562993', 'Cuba', -78.75425, 21.93384, 'T', 'ISL', '00', '', 'CU', [['en', false, '', '']]],
  ],
  'IT:西西里': [['2523119', 'Sicilia', 14.25, 37.75, 'A', 'ADM1', '15', '', 'IT', [['zh', false, '', '']]]],
  'AU:塔斯马尼亚': [['2147291', 'State of Tasmania', 147.0, -42.0, 'A', 'ADM1', '06', '', 'AU', [['zh', false, '', '']]]],
  'AU:tasmania': [
    ['2147291', 'State of Tasmania', 147.0, -42.0, 'A', 'ADM1', '06', '', 'AU', [['en', false, '', '']]],
    ['2147292', 'Tasmania', 147.0, -42.0, 'T', 'ISL', '06', '', 'AU', [['en', false, '', '']]],
    ['8179281', 'Tasmania', 146.75, -42.0, 'T', 'ISL', '06', '', 'AU', [['en', false, '', '']]],
  ],
  'MX:墨西哥': [
    ['3996063', 'Mexico', -102.0, 23.0, 'A', 'PCLI', '00', '', 'MX', [['zh', false, '', '']]],
    ['3523272', 'Estado de México', -99.66667, 19.36667, 'A', 'ADM1', '15', '', 'MX', []],
    ['3527646', 'Ciudad de México', -99.13333, 19.28333, 'A', 'ADM1', '09', '', 'MX', []],
  ],
  'MX:mexico': [
    ['3996063', 'Mexico', -102.0, 23.0, 'A', 'PCLI', '00', '', 'MX', [['en', false, '', '']]],
    ['3523272', 'Estado de México', -99.66667, 19.36667, 'A', 'ADM1', '15', '', 'MX', []],
    ['3527646', 'Ciudad de México', -99.13333, 19.28333, 'A', 'ADM1', '09', '', 'MX', []],
  ],
  'LU:luxembourg': [
    ['2960313', 'Grand Duchy of Luxembourg', 6.16667, 49.75, 'A', 'PCLI', '00', '', 'LU', [['en', false, '', '']]],
    ['2960314', 'District de Luxembourg', 6.09, 49.6278, 'A', 'ADM1H', '03', '', 'LU', []],
    ['2960315', 'Luxembourg', 6.17289, 49.61427, 'A', 'ADM1', 'LU', '', 'LU', []],
  ],
  'MQ:martinique': [
    ['3570311', 'Martinique', -61.0, 14.66667, 'A', 'PCLD', '00', '', 'MQ', [['en', false, '', '']]],
    ['6690603', 'Martinique', -60.99961, 14.66655, 'A', 'ADM1', 'MQ', '', 'MQ', []],
  ],
  'NO:挪威': [['3144096', 'Kingdom of Norway', 10.0, 62.0, 'A', 'PCLI', '00', '', 'NO', [['zh', false, '', '']]]],
  'NO:norge': [
    ['3144096', 'Kingdom of Norway', 10.0, 62.0, 'A', 'PCLI', '00', '', 'NO', []],
    ['9151180', 'Norge', 10.75072, 60.38049, 'T', 'ISL', '34', '3446', 'NO', []],
  ],
};
const lookupPolityAndTaiwan = async (name: string, country: string) =>
  polityAndTaiwanIndex[`${country}:${geo.normalizePlace(name)}`] ?? islandTerritoryIndex[`${country}:${geo.normalizePlace(name)}`] ?? [];
// Actual GeoNames rows from the published snapshot for Incheon, Daejeon, Daegu, Suwon, Wonsan, Hamhung, Chongjin, Haiphong, Taoyuan, Davao, Quebec, and Yerevan.
const formalCityIndex: Record<string, geo.GeoRecord[]> = {
  'KR:仁川': [['1843561', 'Incheon', 126.70017, 37.46178, 'A', 'ADM1', '12', '', 'KR', [['ja', false, '', '']]]],
  'KR:仁川广域市': [['1843564', 'Incheon', 126.70515, 37.45646, 'P', 'PPLA', '12', '', 'KR', [['zh-CN', false, '', '']]]],
  'KR:incheon': [
    ['1843561', 'Incheon', 126.70017, 37.46178, 'A', 'ADM1', '12', '', 'KR', [['en', false, '', '']]],
    ['1843564', 'Incheon', 126.70515, 37.45646, 'P', 'PPLA', '12', '', 'KR', [['en', false, '', '']]],
    ['1843565', 'Incheon', 126.7, 35.07317, 'P', 'PPL', '16', '36040', 'KR', []],
    ['1897385', 'Incheonyeok', 126.61696, 37.47638, 'S', 'RSTN', '12', '23010', 'KR', []],
  ],
  'KR:inchon': [
    ['1843564', 'Incheon', 126.70515, 37.45646, 'P', 'PPLA', '12', '', 'KR', []],
    ['1843565', 'Incheon', 126.7, 35.07317, 'P', 'PPL', '16', '36040', 'KR', []],
    ['1897385', 'Incheonyeok', 126.61696, 37.47638, 'S', 'RSTN', '12', '23010', 'KR', []],
    ['11982755', 'Inchon', 126.6251, 35.55479, 'P', 'PPL', '03', '35370', 'KR', []],
  ],
  'KR:大田': [['1835224', 'Daejeon', 127.41667, 36.33333, 'A', 'ADM1', '19', '', 'KR', [['ko', false, '', '']]]],
  'KR:大田广域市': [['1835235', 'Daejeon', 127.38493, 36.34913, 'P', 'PPLA', '19', '', 'KR', [['zh-CN', false, '', '']]]],
  'KR:daejeon': [
    ['1835219', 'Daejeon', 127.26647, 34.70931, 'P', 'PPL', '16', '36350', 'KR', []],
    ['1835224', 'Daejeon', 127.41667, 36.33333, 'A', 'ADM1', '19', '', 'KR', [['en', false, '', '']]],
    ['1835235', 'Daejeon', 127.38493, 36.34913, 'P', 'PPLA', '19', '', 'KR', [['en', false, '', '']]],
  ],
  'KR:taejon': [
    ['1835219', 'Daejeon', 127.26647, 34.70931, 'P', 'PPL', '16', '36350', 'KR', []],
    ['1835235', 'Daejeon', 127.38493, 36.34913, 'P', 'PPLA', '19', '', 'KR', []],
  ],
  'KR:大邱': [['1835327', 'Daegu', 128.65, 35.96667, 'A', 'ADM1', '15', '', 'KR', [['ko', false, '', '']]]],
  'KR:大邱广域市': [['1835329', 'Daegu', 128.59111, 35.87028, 'P', 'PPLA', '15', '', 'KR', [['wuu', false, '', '']]]],
  'KR:daegu': [
    ['1835327', 'Daegu', 128.65, 35.96667, 'A', 'ADM1', '15', '', 'KR', [['en', false, '', '']]],
    ['1835329', 'Daegu', 128.59111, 35.87028, 'P', 'PPLA', '15', '', 'KR', [['en', false, '', '']]],
  ],
  'KR:釜山': [
    ['1838519', 'Busan', 129.05, 35.13333, 'A', 'ADM1', '10', '', 'KR', [['zh', false, '', '']]],
    ['1838524', 'Busan', 129.03004, 35.10168, 'P', 'PPLA', '10', '', 'KR', [['zh', false, '', '']]],
  ],
  'KR:水原市': [
    ['1835551', 'Suwon-si', 127.00993, 37.28586, 'A', 'ADM2', '13', '31010', 'KR', [['zh', false, '', '']]],
    ['1835553', 'Suwon', 127.00889, 37.29111, 'P', 'PPLA', '13', '31010', 'KR', [['zh', false, '', '']]],
  ],
  'KR:清州市': [['1845604', 'Cheongju-si', 127.48972, 36.63722, 'P', 'PPLA', '05', '33040', 'KR', [['zh', false, '', '']]]],
  'KR:cheongju': [['1845604', 'Cheongju-si', 127.48972, 36.63722, 'P', 'PPLA', '05', '33040', 'KR', [['en', false, '', '']]]],
  'KR:suwon': [
    ['1835551', 'Suwon-si', 127.00993, 37.28586, 'A', 'ADM2', '13', '31010', 'KR', []],
    ['1835553', 'Suwon', 127.00889, 37.29111, 'P', 'PPLA', '13', '31010', 'KR', [['en', false, '', '']]],
    ['11906993', 'Suwon', 126.53487, 35.35881, 'P', 'PPL', '03', '35370', 'KR', []],
  ],
  'KP:元山': [['1866922', 'Wŏnsan', 124.55449, 39.91954, 'P', 'PPL', '11', '', 'KP', []]],
  'KP:元山市': [['1866923', 'Wŏnsan', 127.44361, 39.15278, 'P', 'PPLA', '09', '', 'KP', [['zh', false, '', '']]]],
  'KP:wonsan': [
    ['1866905', 'Wŏnsan-si', 127.35417, 39.14, 'A', 'ADM2', '09', '1866905', 'KP', []],
    ['1866922', 'Wŏnsan', 124.55449, 39.91954, 'P', 'PPL', '11', '', 'KP', []],
    ['1866923', 'Wŏnsan', 127.44361, 39.15278, 'P', 'PPLA', '09', '', 'KP', [['en', false, '', '']]],
  ],
  'KP:咸興市': [['1877449', 'Hamhŭng', 127.53639, 39.91833, 'P', 'PPLA', '03', '', 'KP', [['zh', false, '', '']]]],
  'KP:hamhung': [
    ['1877449', 'Hamhŭng', 127.53639, 39.91833, 'P', 'PPLA', '03', '', 'KP', [['en', false, '', '']]],
    ['6273468', 'Hamhŭng-yŏk', 127.54514, 39.9118, 'S', 'RSTN', '03', '', 'KP', []],
  ],
  'KP:清津市': [['2044757', 'Chongjin', 129.77583, 41.79556, 'P', 'PPLA', '17', '', 'KP', [['zh', false, '', '']]]],
  'KP:chongjin': [
    ['2044754', 'Ch’ŏngjin-si', 129.83194, 41.88722, 'A', 'ADM2', '17', '2044754', 'KP', []],
    ['2044757', 'Chongjin', 129.77583, 41.79556, 'P', 'PPLA', '17', '', 'KP', [['en', false, '', '']]],
  ],
  'VN:海防': [['1581297', 'Thành Phố Hải Phòng', 106.66667, 20.8, 'A', 'ADM1H', 'x13', '', 'VN', [['zh', false, '', '']]]],
  'VN:海防市': [
    ['1581297', 'Thành Phố Hải Phòng', 106.66667, 20.8, 'A', 'ADM1H', 'x13', '', 'VN', [['zh', false, '', '']]],
    ['1581298', 'Haiphong', 106.68345, 20.86481, 'P', 'PPLA', '31', '', 'VN', [['zh', false, '', '']]],
  ],
  'VN:haiphong': [
    ['1581297', 'Thành Phố Hải Phòng', 106.66667, 20.8, 'A', 'ADM1H', 'x13', '', 'VN', []],
    ['1581298', 'Haiphong', 106.68345, 20.86481, 'P', 'PPLA', '31', '', 'VN', [['en', false, '', '']]],
  ],
  'TW:桃園市': [
    ['1667900', 'Taoyuan', 121.24611, 24.895, 'A', 'ADM2', '04', 'TAO', 'TW', [['zh', false, '', '']]],
    ['6696918', 'Taoyuan', 121.29696, 24.99368, 'P', 'PPLA2', '04', 'TAO', 'TW', [['zh', false, '', '']]],
  ],
  'TW:taoyuan': [
    ['1667900', 'Taoyuan', 121.24611, 24.895, 'A', 'ADM2', '04', 'TAO', 'TW', []],
    ['1667906', 'Taoyuan', 121.25, 24.26667, 'P', 'PPL', '04', 'TXG', 'TW', []],
    ['6696918', 'Taoyuan', 121.29696, 24.99368, 'P', 'PPLA2', '04', 'TAO', 'TW', [['en', false, '', '']]],
  ],
  'PH:达沃市': [['1715348', 'Davao', 125.61278, 7.07306, 'P', 'PPLA', '11', '25', 'PH', [['zh', false, '', '']]]],
  'PH:davao': [
    ['1715348', 'Davao', 125.61278, 7.07306, 'P', 'PPLA', '11', '25', 'PH', [['en', false, '', '']]],
    ['7521309', 'Davao', 125.92499, 7.54734, 'A', 'ADM1', '11', '', 'PH', []],
  ],
  'CA:魁北克市': [['6325494', 'Québec', -71.21454, 46.81228, 'P', 'PPLA', '10', '03', 'CA', [['zh', false, '', '']]]],
  'CA:quebec': [
    ['6115047', 'Québec', -71.99907, 52.00017, 'A', 'ADM1', '10', '', 'CA', []],
    ['6325494', 'Québec', -71.21454, 46.81228, 'P', 'PPLA', '10', '03', 'CA', [['en', false, '', '']]],
  ],
  'AM:埃里温': [['616051', 'Yerevan', 44.5, 40.16667, 'A', 'ADM1', '11', '', 'AM', [['zh', false, '', '']]]],
  'AM:埃里温省': [['616051', 'Yerevan', 44.5, 40.16667, 'A', 'ADM1', '11', '', 'AM', [['zh', false, '', '']]]],
  'AM:yerevan': [
    ['616051', 'Yerevan', 44.5, 40.16667, 'A', 'ADM1', '11', '', 'AM', [['en', false, '', '']]],
    ['616052', 'Yerevan', 44.5126, 40.17765, 'P', 'PPLC', '11', '', 'AM', [['en', false, '', '']]],
  ],
  'CN:山西': [shanxi],
  'CN:shanxi': [shanxi],
  'JP:冲绳': [['1854345', 'Okinawa', 127.93333, 26.5, 'A', 'ADM1', '47', '', 'JP', []]],
  'JP:okinawa': [
    ['1854345', 'Okinawa', 127.93333, 26.5, 'A', 'ADM1', '47', '', 'JP', []],
    ['1894616', 'Okinawa', 127.80139, 26.33583, 'P', 'PPLA2', '47', '1854344', 'JP', []],
  ],
};
const lookupFormalCities = async (name: string, country: string) => formalCityIndex[`${country}:${geo.normalizePlace(name)}`] ?? [];
const answer = () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: '平型关', period: '', region: '', places: [query] }) } }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } });
async function setup() {
  const te = makeEnv(), client = new Client(te);
  const { user } = await client.login();
  const form = new FormData(); form.set('file', new File([buildEpub()], 'atlas.epub'));
  const { book } = await (await client.fetch('/api/books', { method: 'POST', body: form })).json() as any;
  await env.BOOKS.put(manifest.key, 'fixture');
  vi.spyOn(geo, 'gazetteerLookup').mockReturnValue(async () => [pass, village]);
  const endpoint = `/api/books/${book.id}/text-atlas`;
  const request = (json: unknown = { text: '平型关位于晋北。', confirmed: true }) => client.fetch(endpoint, { method: 'POST', json });
  return { te, client, user, book, endpoint, request };
}

describe('confirmed text maps', () => {
  it('initializes the revised daily quota from actual usage instead of rejected legacy requests', async () => {
    const { request, user } = await setup(); let calls = 0;
    const day = Math.floor(Date.now() / 86400_000) * 86400_000;
    await env.DB.prepare('INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 38)').bind(`text-atlas:daily:${user.id}`, day).run();
    await env.DB.batch(Array.from({ length: 30 }, (_, i) => env.DB.prepare(
      "INSERT INTO ai_usage (id, operation_id, user_id, feature, provider, requested_model, status, started_at) VALUES (?, ?, ?, 'text_atlas', 'deepseek', 'fixture', 'succeeded', ?)",
    ).bind(`prior-${i}`, `prior-${i}`, user.id, day + 1)));
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    expect((await request()).status).toBe(200);
    expect(await (await request()).json()).toMatchObject({ cached: true });
    expect(calls).toBe(1);
    expect(await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(`text-atlas:daily:v2:${user.id}`).first()).toEqual({ count: 31 });
  });

  it('reports a daily quota separately, preserves cached maps, and allows manual retry after reset', async () => {
    const { request, user, book } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    await request();
    const key = `text-atlas:daily:v2:${user.id}`;
    await env.DB.prepare('UPDATE rate_limits SET count = 120 WHERE key = ?').bind(key).run();
    expect(await (await request()).json()).toMatchObject({ cached: true });
    for (let i = 0; i < 2; i++) {
      const response = await request({ text: '平型关新的段落', confirmed: true });
      expect(response.status).toBe(429);
      const body = await response.json() as any;
      expect(body.error.code).toBe('text_atlas_daily_limit');
      expect(body.error.limit).toBe(120);
      expect(body.error.resetAt).toBeGreaterThan(Date.now());
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect(calls).toBe(1);
    expect(await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(key).first()).toEqual({ count: 120 });
    const jobs = await env.BOOKS.list({ prefix: `${atlasPrefix(user.id, book.id)}text/` });
    const statuses = await Promise.all(jobs.objects.map(async o => (await (await env.BOOKS.get(o.key))!.json<any>()).status));
    expect(statuses.sort()).toEqual(['rate_limited', 'ready']);
    await env.DB.prepare('UPDATE rate_limits SET count = 119 WHERE key = ?').bind(key).run();
    // No special retry flag is needed after a quota rejection; no model was attempted.
    expect((await request({ text: '平型关新的段落', confirmed: true })).status).toBe(200);
    expect(calls).toBe(2);
  });

  it('limits new inference bursts without charging the daily allowance or blocking cached maps', async () => {
    const { request, user } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    await request();
    await env.DB.prepare('UPDATE rate_limits SET count = 6 WHERE key = ?').bind(`text-atlas:infer:${user.id}`).run();
    const blocked = await request({ text: '另一个平型关段落', confirmed: true });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: { code: 'text_atlas_minute_limit' } });
    expect(Number(blocked.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    expect(await (await request()).json()).toMatchObject({ cached: true });
    expect(calls).toBe(1);
    expect(await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(`text-atlas:daily:v2:${user.id}`).first()).toEqual({ count: 1 });
  });

  it('atomically admits only one of two different passages competing for the last daily slot', async () => {
    const { request, user } = await setup(); let calls = 0;
    const day = Math.floor(Date.now() / 86400_000) * 86400_000;
    await env.DB.prepare('INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 119)').bind(`text-atlas:daily:v2:${user.id}`, day).run();
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    const responses = await Promise.all(['平型关第一段', '平型关第二段'].map(text => request({ text, confirmed: true })));
    expect(responses.map(r => r.status).sort()).toEqual([200, 429]);
    expect(calls).toBe(1);
    expect(await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(`text-atlas:daily:v2:${user.id}`).first()).toEqual({ count: 120 });
  });

  it('requires ownership and a second confirmation to remove a place from this book only', async () => {
    const { request, client, te, book, user } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    const first = await (await request()).json() as TextAtlasResult;
    await request({ text: '再次提到平型关。', confirmed: true });
    await env.BOOKS.put(`${atlasPrefix(user.id, book.id)}content/image.json`, JSON.stringify({ result: {
      status: 'recognized', map: { ...first.map, image: { sha256: 'a'.repeat(64), bytes: 100 } }, recognizedAt: 1,
    } }));
    const endpoint = `/api/books/${book.id}/text-atlas/places/geonames%3A1798648`;
    const remove = (json: unknown = { confirmed: true }) => client.fetch(endpoint, { method: 'DELETE', json });
    expect((await remove({})).status).toBe(400);
    expect((await remove({ confirmed: false })).status).toBe(400);
    expect((await new Client(te).fetch(endpoint, { method: 'DELETE', json: { confirmed: true } })).status).toBe(401);
    const other = new Client(te); await other.login('delete-other@example.com');
    expect((await other.fetch(endpoint, { method: 'DELETE', json: { confirmed: true } })).status).toBe(404);
    expect((await client.fetch(`/api/books/${book.id}/text-atlas/places/bad-id`, { method: 'DELETE', json: { confirmed: true } })).status).toBe(400);
    expect((await remove()).status).toBe(200);
    expect((await remove()).status).toBe(200);
    const page = await (await client.fetch(`/api/books/${book.id}/atlas`)).json() as any;
    expect(page.excludedPlaceIds).toEqual(['geonames:1798648']);
    expect(page.maps[0].map.places[0].id).toBe('geonames:1798648');
    expect(page.textMaps).toHaveLength(2);
    expect(page.textMaps.every((r: TextAtlasResult) => r.map === null)).toBe(true);
    expect(mergeTextMaps([first, ...page.textMaps])).toBeNull();
    expect(await (await request()).json()).toMatchObject({ cached: true, map: null, excludedPlaceIds: ['geonames:1798648'] });
    expect(calls).toBe(2);
    // Other books are unaffected; deleting the book also removes its exclusion markers.
    const form = new FormData(); form.set('file', new File([buildEpub()], 'other.epub'));
    const { book: otherBook } = await (await client.fetch('/api/books', { method: 'POST', body: form })).json() as any;
    expect(await (await client.fetch(`/api/books/${otherBook.id}/atlas`)).json()).toMatchObject({ excludedPlaceIds: [] });
    await client.fetch(`/api/books/${book.id}`, { method: 'DELETE' });
    expect((await env.BOOKS.list({ prefix: atlasPrefix(user.id, book.id) })).objects).toHaveLength(0);
  });

  it('does not resurrect a removed place when an in-flight recognition finishes', async () => {
    const { request, client, book } = await setup(); let release!: () => void, started!: () => void;
    const gate = new Promise<void>(r => { release = r; }), ready = new Promise<void>(r => { started = r; });
    restore = mockFetch({ 'https://llm.test/chat/completions': async () => { started(); await gate; return answer(); } }).restore;
    const pending = request(); await ready;
    expect((await client.fetch(`/api/books/${book.id}/text-atlas/places/geonames%3A1798648`, { method: 'DELETE', json: { confirmed: true } })).status).toBe(200);
    release();
    expect(await (await pending).json()).toMatchObject({ status: 'ready', map: null, excludedPlaceIds: ['geonames:1798648'] });
    expect(await (await request()).json()).toMatchObject({ cached: true, map: null });
  });

  it('filters IDs rather than names and recomputes extents without mutating recognition caches', () => {
    const p = (id: string, x: number) => ({ id, name: '同名', modernName: 'Place', coordinates: [x, 30] as [number, number], imagePoint: null, source: 'GeoNames' as const, sourceUrl: '', featureCode: 'PPL' });
    const result: TextAtlasResult = { status: 'ready', cached: true, createdAt: 1, unresolved: [], map: {
      id: 'passage', title: 'Places', number: '', period: '', bounds: [[0, 0], [150, 60]], center: [70, 30], places: [p('geonames:1', 1), p('geonames:2', 140)],
    } };
    const filtered = excludeTextPlaces(result, ['geonames:2']);
    expect(filtered.map?.places.map(p => p.id)).toEqual(['geonames:1']);
    expect(filtered.map!.bounds[1][0]).toBeLessThan(2);
    expect(result.map?.places).toHaveLength(2);
    expect(mergeTextMaps([result], ['geonames:2'])?.map?.places).toHaveLength(1);
    expect(excludeTextPlaces(filtered, ['geonames:1']).map).toBeNull();
  });

  it('requires authentication, ownership and explicit consent before paid work', async () => {
    const { request, endpoint, te, user, book } = await setup();
    let calls = 0; restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    for (const json of [{ text: '平型关' }, { text: '平型关', confirmed: false }, { text: '平型关', confirmed: true, extra: true }, { text: 'a'.repeat(6001), confirmed: true }]) expect((await request(json)).status).toBe(400);
    expect((await new Client(te).fetch(endpoint, { method: 'POST', json: { text: '平型关', confirmed: true } })).status).toBe(401);
    const other = new Client(te); await other.login('other@example.com');
    expect((await other.fetch(endpoint, { method: 'POST', json: { text: '平型关', confirmed: true } })).status).toBe(404);
    expect(calls).toBe(0);
    expect((await env.BOOKS.list({ prefix: atlasPrefix(user.id, book.id) })).objects).toHaveLength(0);
    expect((await env.DB.prepare("SELECT * FROM ai_usage WHERE feature = 'text_atlas'").all()).results).toHaveLength(0);
  });

  it('grounds coordinates, records usage and reuses saved results without another call', async () => {
    const { request, book } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    const first = await request(); expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'ready', cached: false, map: { places: [{ id: 'geonames:1798648', coordinates: [113.93333, 39.33333] }] } });
    expect(await (await request()).json()).toMatchObject({ cached: true }); expect(calls).toBe(1);
    expect((await env.DB.prepare("SELECT * FROM ai_usage WHERE feature = 'text_atlas'").all()).results).toMatchObject([{ book_id: book.id, status: 'succeeded', total_tokens: 140, usage_status: 'reported' }]);
  });

  it('persists source locators on initial recognition and cache hits without re-calling AI', async () => {
    const { request, client, book } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    const loc1 = { chapter: 2, start: 10, end: 18 };
    const loc2 = { chapter: 5, start: 40, end: 48 };
    expect((await request({ text: '平型关位于晋北。', locator: { chapter: 0, start: 5, end: 5 }, confirmed: true })).status).toBe(400);
    expect((await request({ text: '平型关位于晋北。', locator: { chapter: -1, start: 0, end: 5 }, confirmed: true })).status).toBe(400);
    const first = await request({ text: '平型关位于晋北。', locator: loc1, confirmed: true });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ cached: false, locators: [loc1] });
    const hit = await request({ text: '平型关位于晋北。', locator: loc2, confirmed: true });
    expect(hit.status).toBe(200);
    expect(await hit.json()).toMatchObject({ cached: true, locators: [loc1, loc2] });
    // Repeating an existing locator does not duplicate it and never calls AI.
    const dup = await request({ text: '平型关位于晋北。', locator: loc2, confirmed: true });
    expect(await dup.json()).toMatchObject({ cached: true, locators: [loc1, loc2] });
    expect(calls).toBe(1);
    const listed = await (await client.fetch(`/api/books/${book.id}/atlas`)).json() as { textMaps: TextAtlasResult[] };
    expect(listed.textMaps[0]?.locators).toEqual([loc1, loc2]);
  });

  it('restores text places alongside image maps, including legacy results, without inference', async () => {
    const { request, client, te, user, book } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    const result = await (await request()).json() as TextAtlasResult;
    const prefix = atlasPrefix(user.id, book.id);
    await env.BOOKS.put(`${prefix}text/legacy.json`, JSON.stringify({ status: 'ready', result: { ...result, createdAt: 1 } }));
    await env.BOOKS.put(`${prefix}text/empty.json`, JSON.stringify({ status: 'ready', result: { ...result, status: 'uncertain', map: null } }));
    await env.BOOKS.put(`${prefix}text/running.json`, JSON.stringify({ status: 'running', startedAt: Date.now() }));
    await env.BOOKS.put(`${prefix}text/failed.json`, JSON.stringify({ status: 'failed', startedAt: Date.now() }));
    const imageMap = { ...result.map, id: 'image-map', image: { sha256: 'a'.repeat(64), bytes: 100 } };
    await env.BOOKS.put(`${prefix}content/image.json`, JSON.stringify({ result: { status: 'recognized', map: imageMap, recognizedAt: 1 } }));
    const endpoint = `/api/books/${book.id}/atlas`;
    const page = await (await client.fetch(endpoint)).json() as any;
    expect(page.maps).toHaveLength(1);
    expect(page.maps[0].map.id).toBe('image-map');
    expect(page.textMaps).toHaveLength(2);
    expect(page.textMaps.every((r: TextAtlasResult) => r.cached)).toBe(true);
    expect(mergeTextMaps(page.textMaps)?.map?.places).toHaveLength(1);
    expect(calls).toBe(1);
    const other = new Client(te); await other.login('other-atlas@example.com');
    expect((await other.fetch(endpoint)).status).toBe(404);
    const form = new FormData(); form.set('file', new File([buildEpub()], 'other.epub'));
    const { book: otherBook } = await (await client.fetch('/api/books', { method: 'POST', body: form })).json() as any;
    expect(await (await client.fetch(`/api/books/${otherBook.id}/atlas`)).json()).toMatchObject({ maps: [], textMaps: [] });
  });

  it('unions passage caches by geographic ID, keeping same-name distinct places and fitting all coordinates', () => {
    const result = (id: string, timestamp: number, placeId: string, longitude: number): TextAtlasResult => ({
      status: 'ready', cached: false, createdAt: timestamp, unresolved: [], map: {
        id, title: 'passage', period: '1937', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0],
        places: [{ id: placeId, name: '同名地点', modernName: id, coordinates: [longitude, 40], imagePoint: null, source: 'GeoNames', sourceUrl: 'https://www.geonames.org/1', featureCode: 'PPL' }],
      },
    });
    const old = result('old', 1, 'geo:1', 179), newer = result('new', 2, 'geo:1', 179), other = result('other', 3, 'geo:2', -179);
    const merged = mergeTextMaps([other, newer, old, newer, { status: 'uncertain', map: null, createdAt: 4, unresolved: ['未知'], cached: true }]);
    expect(merged?.map?.places.map(p => [p.id, p.modernName])).toEqual([['geo:1', 'new'], ['geo:2', 'other']]);
    expect(merged?.map?.period).toBe('');
    expect(merged!.map!.bounds[1][0] - merged!.map!.bounds[0][0]).toBeLessThan(3);
    expect(mergeTextMaps([old, other, newer])).toEqual(merged);
    expect(mergeTextMaps([])).toBeNull();
  });

  it('atomically rejects concurrent generation and never automatically retries a failure', async () => {
    const { request, user } = await setup(); let release!: () => void, started!: () => void, calls = 0;
    const ready = new Promise<void>(r => { started = r; }); const gate = new Promise<void>(r => { release = r; });
    restore = mockFetch({ 'https://llm.test/chat/completions': async () => { calls++; started(); await gate; return new Response('failure', { status: 503 }); } }).restore;
    const work = request(); await ready;
    expect((await request()).status).toBe(409);
    expect(await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(`text-atlas:daily:v2:${user.id}`).first()).toEqual({ count: 1 });
    release(); expect((await work).status).toBe(502);
    expect((await request()).status).toBe(409); expect(calls).toBe(1);
    expect((await request({ text: '平型关位于晋北。', confirmed: true, retry: true })).status).toBe(502); expect(calls).toBe(2);
  });

  it.each(['uncertain', 'wrong-mountain'] as const)('refreshes an affected legacy %s cache only with consent, then reuses it', async kind => {
    const { request, client, book, user } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    const result = await (await request()).json() as TextAtlasResult;
    const key = (await env.BOOKS.list({ prefix: `${atlasPrefix(user.id, book.id)}text/` })).objects[0]!.key;
    const legacy = kind === 'uncertain' ? { ...result, status: 'uncertain', map: null, unresolved: ['平型关'] }
      : { ...result, map: { ...result.map, places: [{ ...result.map!.places[0], featureCode: 'MT', id: 'geonames:7407572' }] } };
    await env.BOOKS.put(key, JSON.stringify({ status: 'ready', startedAt: 1, result: legacy }));
    await client.fetch(`/api/books/${book.id}/atlas`);
    expect((await request({ text: '平型关位于晋北。', confirmed: false })).status).toBe(400);
    expect(calls).toBe(1);
    expect(await (await request()).json()).toMatchObject({ cached: false, map: { places: [{ id: 'geonames:1798648' }] } });
    expect(await (await request()).json()).toMatchObject({ cached: true });
    expect(calls).toBe(2);
    expect((await env.BOOKS.list({ prefix: `${atlasPrefix(user.id, book.id)}text/` })).objects).toHaveLength(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
  });

  it('refreshes v3 unresolved Handan after consent once and preserves complete v3 results', async () => {
    const { request, user, book } = await setup(); let calls = 0;
    const city: geo.PlaceQuery = { name: '邯郸', aliases: ['Handan'], kind: 'city', country: 'CN' };
    vi.mocked(geo.gazetteerLookup).mockReturnValue(async () => handanRows);
    restore = mockFetch({ 'https://llm.test/chat/completions': () => {
      calls++;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: '邯郸', period: '', region: '', places: [city] }) } }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
    } }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:邯郸`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 3,
      result: { status: 'uncertain', map: null, unresolved: ['邯郸'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '邯郸', confirmed: false })).status).toBe(400);
    expect(calls).toBe(0);
    expect(await (await request({ text: '邯郸', confirmed: true })).json()).toMatchObject({ cached: false, status: 'ready', map: { places: [{ id: 'geonames:1808963' }] } });
    expect(await (await request({ text: '邯郸', confirmed: true })).json()).toMatchObject({ cached: true });
    expect(calls).toBe(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 3)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['邯郸'] }, 3)).toBe(false);
    expect(geo.reusableTextResult({ ...saved.result, map: { ...saved.result.map, places: [{ ...saved.result.map.places[0], featureCode: 'MTS' }] } }, 3)).toBe(true);
  });

  it('refreshes v4 unresolved Anyang only after consent and keeps complete v4 results cached', async () => {
    const { request, user, book } = await setup(); let calls = 0;
    const rows = anyangRows;
    vi.mocked(geo.gazetteerLookup).mockReturnValue(async name => rows[geo.normalizePlace(name)] ?? []);
    restore = mockFetch({ 'https://llm.test/chat/completions': () => {
      calls++;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: '安阳', period: '', region: '', places: [{ name: '安阳', aliases: ['Anyang'], kind: 'city', country: 'CN' }] }) } }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
    } }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:安阳`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    await env.BOOKS.put(key, JSON.stringify({ status: 'ready', startedAt: 1, resolverVersion: 4,
      result: { status: 'uncertain', map: null, unresolved: ['安阳'], createdAt: 1, cached: false, cacheId: `text-${digest}` } }));
    expect((await request({ text: '安阳', confirmed: false })).status).toBe(400); expect(calls).toBe(0);
    expect(await (await request({ text: '安阳', confirmed: true })).json()).toMatchObject({ cached: false, status: 'ready', map: { places: [{ id: 'geonames:1785294' }] } });
    expect(await (await request({ text: '安阳', confirmed: true })).json()).toMatchObject({ cached: true }); expect(calls).toBe(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 4)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['其他地点'] }, 4)).toBe(false);
    expect(geo.reusableTextResult({ ...saved.result, map: { ...saved.result.map, places: [{ ...saved.result.map.places[0], featureCode: 'MTS' }] } }, 4)).toBe(true);
  });

  it('refreshes v6 unresolved Hanoi once after consent and reuses the updated pin', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupHan);
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '河内', period: '', region: '', places: [{ ...hanoi, aliases: ['Hà Nội'] }],
    }) } }], usage: { prompt_tokens: 100, completion_tokens: 40 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:河内`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 6,
      result: { status: 'uncertain', map: null, unresolved: ['河内'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '河内', confirmed: false })).status).toBe(400);
    expect(await (await env.BOOKS.get(key))!.json()).toEqual(old);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: '河内', confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({ cached: false, status: 'ready', unresolved: [], map: { places: [{ id: 'geonames:1581130' }] } });
    expect(await (await request({ text: '河内', confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(geo.reusableTextResult({ ...result, map: { ...result.map!, places: [{ ...result.map!.places[0], featureCode: 'MTS' }] } }, 6)).toBe(true);
    expect(geo.reusableTextResult({ ...result, unresolved: ['河内'] }, 6)).toBe(false);
  });

  it('refreshes v7 unresolved Hawaii after consent once and preserves complete v7 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupHawaii);
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '夏威夷', period: '', region: '', places: [{ name: '夏威夷', aliases: ['Hawaii'], kind: 'unknown', country: 'US' }],
    }) } }], usage: { prompt_tokens: 420, completion_tokens: 41 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:夏威夷`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 7,
      result: { status: 'uncertain', map: null, unresolved: ['夏威夷'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '夏威夷', confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: '夏威夷', confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({ cached: false, status: 'ready', unresolved: [], map: { places: [{ id: 'geonames:5855797', coordinates: [-156.38612, 20.78785] }] } });
    expect(await (await request({ text: '夏威夷', confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 7)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['夏威夷'] }, 7)).toBe(false);
  });

  it('refreshes v8 unresolved harbor after consent once and preserves complete v8 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupHarbors);
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '珍珠港事件', period: '', region: '夏威夷', places: [{ name: '珍珠港', aliases: ['Pearl Harbor'], kind: 'harbor_bay', country: 'US' }],
    }) } }], usage: { prompt_tokens: 420, completion_tokens: 45 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:珍珠港`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 8,
      result: { status: 'uncertain', map: null, unresolved: ['珍珠港'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '珍珠港', confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: '珍珠港', confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({ cached: false, status: 'ready', unresolved: [], map: { places: [{ id: 'geonames:5852289', coordinates: [-157.96962, 21.3527], featureCode: 'BAY' }] } });
    expect(await (await request({ text: '珍珠港', confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 8)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['珍珠港'] }, 8)).toBe(false);
  });

  it('refreshes v9 unresolved Guam after consent once and preserves complete v9 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupIslandTerritories);
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '关岛', period: '', region: '', places: [{ name: '关岛', aliases: ['Guam'], kind: 'island', country: 'GU' }],
    }) } }], usage: { prompt_tokens: 420, completion_tokens: 42 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:关岛`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 9,
      result: { status: 'uncertain', map: null, unresolved: ['关岛'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '关岛', confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: '关岛', confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({ cached: false, status: 'ready', unresolved: [], map: { places: [{ id: 'geonames:4043542', coordinates: [144.75311, 13.43103], featureCode: 'ISL', countryCode: 'GU' }] } });
    expect(await (await request({ text: '关岛', confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 9)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['关岛'] }, 9)).toBe(false);
  });

  it('refreshes v10 unresolved Taiwan after consent once and preserves complete v10 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupPolityAndTaiwan);
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '台湾', period: '', region: '', places: [{ name: '台湾', aliases: ['Taiwan'], kind: 'admin', country: 'TW' }],
    }) } }], usage: { prompt_tokens: 420, completion_tokens: 42 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:台湾`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 10,
      result: { status: 'uncertain', map: null, unresolved: ['台湾'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '台湾', confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: '台湾', confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({ cached: false, status: 'ready', unresolved: [], map: { places: [{ id: 'geonames:1668284', coordinates: [121, 24], featureCode: 'PCLI', countryCode: 'TW' }] } });
    expect(await (await request({ text: '台湾', confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 10)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['台湾'] }, 10)).toBe(false);
  });

  it('refreshes v11 unresolved Incheon after consent once and preserves complete v11 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupFormalCities);
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '仁川登陆', period: '', region: '', places: [{ name: '仁川', aliases: ['Incheon'], kind: 'city', country: 'KR' }],
    }) } }], usage: { prompt_tokens: 420, completion_tokens: 42 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:仁川登陆，`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 11,
      result: { status: 'uncertain', map: null, unresolved: ['仁川'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '仁川登陆，', confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: '仁川登陆，', confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({ cached: false, status: 'ready', unresolved: [], map: { places: [{ id: 'geonames:1843564', coordinates: [126.70515, 37.45646], featureCode: 'PPLA', countryCode: 'KR' }] } });
    expect(await (await request({ text: '仁川登陆，', confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 11)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['仁川'] }, 11)).toBe(false);
  });

  it('refreshes v12 unresolved Pearl Harbor using per-place region and tolerates minor LLM formatting slips', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupHarbors);
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '```json\n' + JSON.stringify({
      title: '日军偷袭珍珠港', period: null, region: null,
      places: [
        { name: '太平洋', aliases: [], kind: 'ocean', country: '' },
        { name: '珍珠港', aliases: ['Pearl Harbor', '', 'Pearl Harbour', 'Extra'], kind: 'harbor', country: 'us', region: 'Hawaii' },
      ],
    }) + '\n```' } }], usage: { prompt_tokens: 420, completion_tokens: 55 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:珍珠港`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 12,
      result: { status: 'uncertain', map: null, unresolved: ['珍珠港'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: '珍珠港', confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: '珍珠港', confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({ cached: false, status: 'ready', unresolved: [], map: { places: [{ id: 'geonames:5852289', coordinates: [-157.96962, 21.3527], featureCode: 'BAY', countryCode: 'US' }] } });
    expect(await (await request({ text: '珍珠港', confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 12)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['珍珠港'] }, 12)).toBe(false);
  });

  it('refreshes v13 unresolved Samso-ri and Yongwon-ni after consent once and preserves complete v13 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupKorean);
    const passage = '中国军队对三所里和龙源里的占领，震动了联合国军的整个战线。';
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '三十八军穿插三所里与龙源里', period: '', region: '',
      places: [
        { name: '三所里', aliases: ['삼소리', 'Samso-ri'], kind: 'settlement', country: 'KP' },
        { name: '龙源里', aliases: ['룡원리', 'Yongwon-ni'], kind: 'settlement', country: 'KP' },
      ],
    }) } }], usage: { prompt_tokens: 420, completion_tokens: 68 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:${passage}`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 13,
      result: { status: 'uncertain', map: null, unresolved: ['三所里', '龙源里'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: passage, confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: passage, confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({
      cached: false, status: 'ready', unresolved: [],
      map: { places: [
        { id: 'geonames:1868786', name: '三所里', featureCode: 'PPL', countryCode: 'KP' },
        { id: 'geonames:1866045', name: '龙源里', featureCode: 'PPL', countryCode: 'KP' },
      ] },
    });
    expect(await (await request({ text: passage, confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 13)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['三所里', '龙源里'] }, 13)).toBe(false);
  });

  it('refreshes v14 unresolved Kaechon after consent once and preserves complete v14 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupKorean);
    const passage = '在以价川为中心的方圆十几公里的范围之内，中国军队分成无数支部队将美军分割开来，使价川地域成为世界战争史上规模巨大的血流之地。';
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '价川包围战', period: '', region: '',
      places: [{ name: '价川', aliases: ['개천', 'Kaechon'], kind: 'city', country: 'KP' }],
    }) } }], usage: { prompt_tokens: 420, completion_tokens: 55 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:${passage}`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 14,
      result: { status: 'uncertain', map: null, unresolved: ['价川'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: passage, confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: passage, confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({
      cached: false, status: 'ready', unresolved: [],
      map: { places: [{ id: 'geonames:1876401', name: '价川', featureCode: 'PPL', countryCode: 'KP' }] },
    });
    expect(await (await request({ text: passage, confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 14)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['价川'] }, 14)).toBe(false);
  });

  it('refreshes v15 unresolved Bugok-ri after consent once and preserves complete v15 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupKorean);
    const passage = '中国第三十九军突破临津江之后，其先头部队于回龙寺遭遇美军，随后又在议政府以西的釜谷里围住英军。釜谷里是一个十分显眼的朝鲜地名。';
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '釜谷里战斗', period: '', region: '',
      places: [
        { name: '临津江', aliases: ['임진강', 'Imjin River'], kind: 'river', country: 'KR' },
        { name: '回龙寺', aliases: ['회룡사', 'Hoeryongsa'], kind: 'site', country: 'KR' },
        { name: '议政府', aliases: ['의정부', 'Uijeongbu'], kind: 'city', country: 'KR' },
        { name: '釜谷里', aliases: ['부곡리', 'Bugok-ri'], kind: 'settlement', country: 'KR' },
      ],
    }) } }], usage: { prompt_tokens: 460, completion_tokens: 95 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:${passage}`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 15,
      result: { status: 'uncertain', map: null, unresolved: ['釜谷里'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: passage, confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: passage, confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({
      cached: false, status: 'ready', unresolved: [],
      map: { places: [
        { id: 'geonames:1843607', name: '临津江', featureCode: 'STM', countryCode: 'KR' },
        { id: 'geonames:6801870', name: '回龙寺', featureCode: 'TMPL', countryCode: 'KR' },
        { id: 'geonames:1833788', name: '议政府', featureCode: 'PPL', countryCode: 'KR' },
        { id: 'geonames:6801895', name: '釜谷里', featureCode: 'LCTY', countryCode: 'KR', coordinates: [126.9845, 37.7279] },
      ] },
    });
    expect(await (await request({ text: passage, confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 15)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['釜谷里'] }, 15)).toBe(false);
  });

  it('refreshes v16 unresolved Guman-ri and Wontong-ri after consent once and preserves complete v16 results', async () => {
    const { request, user, book } = await setup();
    vi.mocked(geo.gazetteerLookup).mockReturnValue(lookupKorean);
    const passage = '美第十军指挥的美第二、第七师，荷兰营和法国营以及南朝鲜第五师，位于九万里至元通里一线。';
    const extract = vi.fn(() => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: '朝鲜战争第五次战役防线', period: '', region: '',
      places: [
        { name: '九万里', aliases: ['구만리', 'Kuman-ni'], kind: 'settlement', country: 'KR' },
        { name: '元通里', aliases: ['원통리', 'Wontong-ni'], kind: 'settlement', country: 'KR' },
      ],
    }) } }], usage: { prompt_tokens: 450, completion_tokens: 80 } }));
    restore = mockFetch({ 'https://llm.test/chat/completions': extract }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:${passage}`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    const old = { status: 'ready', startedAt: 1, resolverVersion: 16,
      result: { status: 'uncertain', map: null, unresolved: ['九万里', '元通里'], createdAt: 1, cached: false, cacheId: `text-${digest}` } };
    await env.BOOKS.put(key, JSON.stringify(old));
    expect((await request({ text: passage, confirmed: false })).status).toBe(400);
    expect(extract).not.toHaveBeenCalled();
    const result = await (await request({ text: passage, confirmed: true })).json<TextAtlasResult>();
    expect(result).toMatchObject({
      cached: false, status: 'ready', unresolved: [],
      map: { places: [
        { id: 'geonames:6367685', name: '九万里', featureCode: 'PPL', countryCode: 'KR', coordinates: [127.76444, 38.09639] },
        { id: 'geonames:1833029', name: '元通里', featureCode: 'PPL', countryCode: 'KR', coordinates: [128.20441, 38.12263] },
      ] },
    });
    expect(await (await request({ text: passage, confirmed: true })).json()).toMatchObject({ cached: true, map: result.map });
    expect(extract).toHaveBeenCalledTimes(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 16)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['九万里', '元通里'] }, 16)).toBe(false);
  });

  it('refreshes v5 unresolved Kaifeng only after consent and keeps complete v5 results cached', async () => {
    const { request, user, book } = await setup(); let calls = 0;
    const rows = kaifengRows;
    vi.mocked(geo.gazetteerLookup).mockReturnValue(async name => rows[geo.normalizePlace(name)] ?? []);
    restore = mockFetch({ 'https://llm.test/chat/completions': () => {
      calls++;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: '开封', period: '', region: '', places: [{ name: '开封', aliases: ['Kaifeng'], kind: 'city', country: 'CN' }] }) } }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
    } }).restore;
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:开封`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;
    await env.BOOKS.put(key, JSON.stringify({ status: 'ready', startedAt: 1, resolverVersion: 5,
      result: { status: 'uncertain', map: null, unresolved: ['开封'], createdAt: 1, cached: false, cacheId: `text-${digest}` } }));
    expect((await request({ text: '开封', confirmed: false })).status).toBe(400); expect(calls).toBe(0);
    expect(await (await request({ text: '开封', confirmed: true })).json()).toMatchObject({ cached: false, status: 'ready', map: { places: [{ id: 'geonames:1804879' }] } });
    expect(await (await request({ text: '开封', confirmed: true })).json()).toMatchObject({ cached: true }); expect(calls).toBe(1);
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    expect(saved.resolverVersion).toBe(geo.TEXT_RESOLVER_VERSION);
    expect(geo.reusableTextResult(saved.result, 5)).toBe(true);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['其他地点'] }, 5)).toBe(false);
    expect(geo.reusableTextResult({ ...saved.result, map: { ...saved.result.map, places: [{ ...saved.result.map.places[0], featureCode: 'MTS' }] } }, 5)).toBe(true);
  });

  it('keeps unaffected legacy success and newly unresolved results free of repeated inference', async () => {
    const { request, user, book } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    await request();
    const key = (await env.BOOKS.list({ prefix: `${atlasPrefix(user.id, book.id)}text/` })).objects[0]!.key;
    const old = await (await env.BOOKS.get(key))!.json<any>(); delete old.resolverVersion;
    await env.BOOKS.put(key, JSON.stringify(old));
    expect(await (await request()).json()).toMatchObject({ cached: true });
    vi.mocked(geo.gazetteerLookup).mockReturnValue(async () => []);
    const input = { text: '平型关未能定位。', confirmed: true };
    expect(await (await request(input)).json()).toMatchObject({ status: 'uncertain', cached: false });
    expect(await (await request(input)).json()).toMatchObject({ status: 'uncertain', cached: true });
    expect(calls).toBe(2);
  });

  it('refreshes v2 unresolved city results after consent and reuses v2 complete successes', async () => {
    const { request, user, book } = await setup(); let calls = 0;
    const city: geo.PlaceQuery = { name: '上海', aliases: ['Shanghai'], kind: 'city', country: 'CN' };
    const rows: geo.GeoRecord[] = [
      ['1796236', 'Shanghai', 121.45806, 31.22222, 'P', 'PPLA', '23', '', 'CN', []],
      ['10138757', 'Shanghai', 100.107, 27.0741, 'P', 'PPL', '29', '', 'CN', []],
    ];
    vi.mocked(geo.gazetteerLookup).mockReturnValue(async () => rows);
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: '上海', period: '', region: '', places: [city] }) } }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); } }).restore;
    const input = { text: '上海', confirmed: true };
    expect(await (await request(input)).json()).toMatchObject({ status: 'ready', map: { places: [{ id: 'geonames:1796236' }] } });
    const key = (await env.BOOKS.list({ prefix: `${atlasPrefix(user.id, book.id)}text/` })).objects[0]!.key;
    const saved = await (await env.BOOKS.get(key))!.json<any>();
    await env.BOOKS.put(key, JSON.stringify({ ...saved, resolverVersion: 2 }));
    expect(await (await request(input)).json()).toMatchObject({ cached: true }); expect(calls).toBe(1);
    await env.BOOKS.put(key, JSON.stringify({ ...saved, resolverVersion: 2, result: { ...saved.result, status: 'uncertain', map: null, unresolved: ['上海'] } }));
    expect((await request({ ...input, confirmed: false })).status).toBe(400); expect(calls).toBe(1);
    expect(await (await request(input)).json()).toMatchObject({ cached: false, status: 'ready', map: { places: [{ id: 'geonames:1796236' }] } });
    expect(await (await request(input)).json()).toMatchObject({ cached: true }); expect(calls).toBe(2);
    expect(geo.reusableTextResult({ ...saved.result, unresolved: ['其他地点'] }, 2)).toBe(false);
    expect(geo.reusableTextResult({ ...saved.result, map: { ...saved.result.map, places: [{ ...saved.result.map.places[0], featureCode: 'MTS' }] } }, 2)).toBe(true);
  });

  it('replaces a corrected passage in the union instead of retaining its wrong point', () => {
    const result = (placeId: string, createdAt: number): TextAtlasResult => ({ status: 'ready', cached: true, createdAt, unresolved: [],
      map: { id: 'same-passage', title: '五台山', period: '', number: '', bounds: [[100, 30], [115, 40]], center: [113, 39],
        places: [{ id: placeId, name: '五台山', modernName: 'Wutai', coordinates: [113, 39], imagePoint: null, source: 'GeoNames', sourceUrl: '', featureCode: 'MTS' }] } });
    const wrong = result('geonames:7407572', 1), fixed = result('geonames:1790956', 2);
    expect(mergeTextMaps([fixed, wrong])?.map?.places.map(p => p.id)).toEqual(['geonames:1790956']);
    expect(mergeTextMaps([wrong, { status: 'uncertain', cacheId: 'same-passage', map: null, createdAt: 3, cached: false, unresolved: ['五台山'] }])).toBeNull();
  });

  it('does not bill when the gazetteer is unavailable and removes caches with the book', async () => {
    const { request, user, book, client } = await setup(); let calls = 0;
    restore = mockFetch({ 'https://llm.test/chat/completions': () => { calls++; return answer(); } }).restore;
    await env.BOOKS.delete(manifest.key); expect((await request()).status).toBe(503); expect(calls).toBe(0);
    await env.BOOKS.put(manifest.key, 'fixture'); expect((await request()).status).toBe(200);
    expect((await client.fetch(`/api/books/${book.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await env.BOOKS.list({ prefix: atlasPrefix(user.id, book.id) })).objects).toHaveLength(0);
  });
});

describe('place disambiguation', () => {
  it('matches Hanoi within Vietnam and retains the selected spelling with or without a Latin alias', async () => {
    for (const name of ['河内', '河內']) for (const aliases of [[], ['Hanoi'], ['Hà Nội']]) {
      const { places, unresolved } = await geo.resolveTextPlaces([{ ...hanoi, name, aliases }], '', lookupHan);
      expect(unresolved).toEqual([]);
      expect(places).toMatchObject([{ id: 'geonames:1581130', name, coordinates: [105.84117, 21.0245], countryCode: 'VN' }]);
    }
    const lookup = vi.fn(lookupHan);
    expect(await geo.resolveTextPlaces([{ ...hanoi, country: 'CN' }], '', lookup)).toEqual({ places: [], unresolved: ['河内'] });
    expect(lookup.mock.calls.every(([, country]) => country === 'CN')).toBe(true);
  });

  it('matches other foreign cities in both script directions using GeoNames spellings', async () => {
    for (const [name, country, id] of [['维也纳', 'AT', '2761369'], ['维也納', 'AT', '2761369'], ['维·也纳', 'AT', '2761369'], ['內羅畢', 'KE', '184745']]) {
      const result = await geo.resolveTextPlaces([{ ...hanoi, name, country }], '', lookupHan);
      expect(result.places).toMatchObject([{ id: `geonames:${id}`, name, countryCode: country }]);
    }
  });

  it('keeps exact spellings and does not guess from ambiguous character conversions', async () => {
    const exact = hanRows['VN:河內']![0];
    const lookup = vi.fn(async (name: string) => name === '河内' || name === '發城' || name === '髮城' ? [exact] : []);
    expect((await geo.resolveTextPlaces([hanoi], '', lookup)).places).toHaveLength(1);
    expect(lookup.mock.calls.map(([name]) => name)).toEqual(['河内']);
    lookup.mockClear();
    expect((await geo.resolveTextPlaces([{ ...hanoi, name: '发城' }], '', lookup)).unresolved).toEqual(['发城']);
    expect(lookup.mock.calls.map(([name]) => name)).toEqual(['发城']);
  });

  it('preserves exact source-name decisions when an optional model alias has only a converted match', async () => {
    const capital = hanRows['VN:河內']![0];
    const village: geo.GeoRecord = ['village', 'Village', 102, 20, 'P', 'PPL', 'other-region', '', 'VN', []];
    const data: Record<string, geo.GeoRecord[]> = { '河内': [capital, village], '譯名': [village] };
    const lookup = vi.fn(async (name: string) => data[name] ?? []);
    expect((await geo.resolveTextPlaces([{ ...hanoi, aliases: ['译名'] }], '', lookup)).places[0]?.id).toBe('geonames:1581130');
    expect(lookup.mock.calls.map(([name]) => name)).toEqual(['河内', '译名']);
    expect((await geo.resolveTextPlaces([{ ...hanoi, name: 'Example', aliases: ['译名'] }], '', lookup)).places[0]?.id).toBe('geonames:village');
  });

  it('requires a unique compatible converted match and respects aliases and province', async () => {
    const capital = hanRows['VN:河內']![0];
    const other: geo.GeoRecord = ['other', 'Other settlement', 102, 20, 'P', 'PPL', 'other-region', '', 'VN', []];
    const province: geo.GeoRecord = ['province', 'Province', 102, 20, 'A', 'ADM1', 'other-region', '', 'VN', []];
    const anchor: geo.GeoRecord = ['anchor', 'Nearby', capital[2], capital[3], 'P', 'PPL', capital[6], '', 'VN', []];
    const rows: Record<string, geo.GeoRecord[]> = { '河內': [capital, other], '另一地': [anchor], '邊省': [province] };
    const lookup = async (name: string) => rows[name] ?? [];
    expect((await geo.resolveTextPlaces([hanoi, { ...hanoi, name: '另一地' }], '', lookup)).unresolved).toEqual(['河内']);
    expect((await geo.resolveTextPlaces([hanoi], '邊省', lookup)).places[0]?.id).toBe('geonames:other');
    const restricted = async (name: string) => name === '河內' ? [capital] : lookup(name);
    expect((await geo.resolveTextPlaces([hanoi], '边省', restricted)).unresolved).toEqual(['河内']);
    const anotherProvince: geo.GeoRecord = ['another-province', 'Second province', 103, 21, 'A', 'ADM1', 'second', '', 'VN', []];
    const ambiguousRegion = async (name: string) => name === '河内' ? [capital] : name === '邊省' ? [province, anotherProvince] : [];
    expect((await geo.resolveTextPlaces([hanoi], '边省', ambiguousRegion)).unresolved).toEqual(['河内']);
    expect((await geo.resolveTextPlaces([{ ...hanoi, aliases: ['另一地'] }], '', restricted)).unresolved).toEqual(['河内']);
    expect((await geo.resolveTextPlaces([{ ...hanoi, kind: 'mountain' }], '', restricted)).unresolved).toEqual(['河内']);
  });

  it('resolves Anyang short/formal names against the published multilingual index', async () => {
    const rows = anyangRows;
    const henan: geo.GeoRecord = ['henan', 'Henan', 113.5, 34, 'A', 'ADM1', '09', '', 'CN', []];
    const lookup = async (name: string) => name === '河南' ? [henan] : rows[geo.normalizePlace(name)] ?? [];
    for (const name of ['安阳', '安阳市']) for (const aliases of [[], ['Anyang']]) for (const region of ['', '河南']) {
      const result = await geo.resolveTextPlaces([{ name, aliases, kind: 'city', country: 'CN' }], region, lookup);
      expect(result.unresolved).toEqual([]);
      expect(result.places[0]).toMatchObject({ id: 'geonames:1785294', coordinates: [114.38278, 36.096] });
    }
    // Chinese source spelling genuinely lacks the city: a strict alias intersection lost it.
    expect(rows['安阳']!.some(r => r[0] === '1785294')).toBe(false);
    expect(rows['安阳市']!.some(r => r[0] === '1785294')).toBe(true);
  });

  it('resolves a Chinese city with a generic PPL code using its formal city name and matching ADM2', async () => {
    const lookup = async (name: string) => kaifengRows[geo.normalizePlace(name)] ?? [];
    for (const name of ['开封', '开封市']) for (const aliases of [[], ['Kaifeng']]) {
      const result = await geo.resolveTextPlaces([{ name, aliases, kind: 'city', country: 'CN' }], '', lookup);
      expect(result.unresolved).toEqual([]);
      expect(result.places).toMatchObject([{ id: 'geonames:1804879', coordinates: [114.30742, 34.7986], featureCode: 'PPL' }]);
    }
  });

  it('does not use formal-city evidence to override a province, conflicting alias or settlement type', async () => {
    const province: geo.GeoRecord = ['province', 'Sichuan', 104, 30, 'A', 'ADM1', '32', '', 'CN', []];
    const lookup = async (name: string) => name === '四川' ? [province] : name === '明确村庄' ? [kaifengRows['开封']![3]!] : kaifengRows[geo.normalizePlace(name)] ?? [];
    const q: geo.PlaceQuery = { name: '开封', aliases: [], kind: 'city', country: 'CN' };
    expect((await geo.resolveTextPlaces([q], '四川', lookup)).unresolved).toEqual(['开封']);
    expect((await geo.resolveTextPlaces([{ ...q, aliases: ['明确村庄'] }], '', lookup)).places[0]?.id).toBe('geonames:1804881');
    for (const kind of ['settlement', 'unknown'] as const) expect((await geo.resolveTextPlaces([{ ...q, kind }], '', lookup)).unresolved).toEqual(['开封']);
  });

  it('requires unique formal municipality and settlement evidence, including matching jurisdiction codes', async () => {
    const city: geo.GeoRecord = ['city', 'Example', 114, 35, 'P', 'PPL', '09', '4102', 'CN', []];
    const admin: geo.GeoRecord = ['admin', 'Example Shi', 114.2, 35, 'A', 'ADM2', '09', '4102', 'CN', []];
    const village: geo.GeoRecord = ['village', 'Example', 105, 31, 'P', 'PPL', '32', '5108', 'CN', []];
    const q: geo.PlaceQuery = { name: '示例', aliases: [], kind: 'city', country: 'CN' };
    const resolve = (formal: geo.GeoRecord[]) => geo.resolveTextPlaces([q], '', async name => name === '示例市' ? formal : [city, village]);
    expect((await resolve([city, admin])).places[0]?.id).toBe('geonames:city');
    for (const formal of [[city], [admin], [city, { ...admin, 7: 'different' }], [city, { ...admin, 6: '' }], [city, village, { ...admin, 7: '5108' }], [city, admin, { ...admin, 0: 'peer', 6: '32', 7: '5108' }], [city, village, admin, { ...admin, 0: 'peer', 6: '32', 7: '5108' }]]) {
      expect((await resolve(formal)).unresolved).toEqual(['示例']);
    }
    expect((await geo.resolveTextPlaces([{ ...q, country: 'JP' }], '', async () => [city, admin, village])).places).toEqual([]);
  });

  it('preserves province, settlement, conflicting alias and competing-city constraints for Chinese names', async () => {
    const rows = anyangRows;
    const hubei: geo.GeoRecord = ['hubei', 'Hubei', 112, 31, 'A', 'ADM1', '12', '', 'CN', []];
    const q: geo.PlaceQuery = { name: '安阳', aliases: ['Anyang'], kind: 'city', country: 'CN' };
    const lookup = async (name: string) => name === '湖北' ? [hubei] : name === '安阳县' ? [rows['安阳']![0]!] : rows[geo.normalizePlace(name)] ?? [];
    expect((await geo.resolveTextPlaces([q], '湖北', lookup)).places[0]?.id).toBe('geonames:1817945');
    expect((await geo.resolveTextPlaces([{ ...q, aliases: ['安阳县'] }], '', lookup)).places).toEqual([]);
    for (const kind of ['settlement', 'unknown'] as const) expect((await geo.resolveTextPlaces([{ ...q, kind }], '', lookup)).unresolved).toEqual(['安阳']);
    const city = rows['安阳市']![0]!;
    const competing = { ...city, 0: 'another-city', 6: 'another-province' };
    expect((await geo.resolveTextPlaces([q], '', async name => [...await lookup(name), competing])).unresolved).toEqual(['安阳']);
  });

  it('uses city name variants generically without rewriting explicit county/town/village names or non-Han foreign places', async () => {
    const city: geo.GeoRecord = ['city', 'Example', 110, 30, 'P', 'PPLA2', 'a', 'b', 'CN', []];
    const lookup = vi.fn(async (name: string) => name === '示例市' ? [city] : []);
    expect((await geo.resolveTextPlaces([{ name: '示例', aliases: [], kind: 'city', country: 'CN' }], '', lookup)).places[0]?.id).toBe('geonames:city');
    for (const name of ['示例县', '示例區', '示例镇', '示例村']) {
      lookup.mockClear(); await geo.resolveTextPlaces([{ name, aliases: [], kind: 'city', country: 'CN' }], '', lookup);
      expect(lookup.mock.calls[0][0]).toBe(name);
      expect(lookup.mock.calls.every(([spelling]) => /^示例[县縣区區镇鎮村]$/.test(spelling))).toBe(true);
    }
    // Foreign country isolation still holds and non-Han/settlement names are never suffixed.
    lookup.mockClear();
    expect((await geo.resolveTextPlaces([{ name: '示例', aliases: [], kind: 'city', country: 'JP' }], '', lookup)).places).toEqual([]);
    lookup.mockClear(); await geo.resolveTextPlaces([{ name: 'Example', aliases: [], kind: 'city', country: 'JP' }], '', lookup);
    expect(lookup.mock.calls.map(call => call[0])).toEqual(['Example']);
    lookup.mockClear(); await geo.resolveTextPlaces([{ name: '示例', aliases: [], kind: 'settlement', country: 'JP' }], '', lookup);
    expect(lookup.mock.calls.map(call => call[0])).toEqual(['示例']);
  });

  it('resolves the published Handan rows while preserving explicit district or unknown interpretations', async () => {
    const q: geo.PlaceQuery = { name: '邯郸', aliases: [], kind: 'city', country: 'CN' };
    const lookup = async (name: string) => name === 'Hanshan' ? [handanRows[3]!] : handanRows;
    for (const aliases of [[], ['Handan']]) {
      const result = await geo.resolveTextPlaces([{ ...q, aliases }], '', lookup);
      expect(result.unresolved).toEqual([]);
      expect(result.places[0]).toMatchObject({ id: 'geonames:1808963', coordinates: [114.48764, 36.60999] });
    }
    expect((await geo.resolveTextPlaces([{ ...q, aliases: ['Hanshan'] }], '', lookup)).places[0]?.id).toBe('geonames:1812147');
    for (const kind of ['settlement', 'admin', 'unknown'] as const) {
      expect((await geo.resolveTextPlaces([{ ...q, kind }], '', lookup)).unresolved).toEqual(['邯郸']);
    }
  });

  it('uses parent/district evidence globally without ranking unrelated or competing city seats', async () => {
    const parent: geo.GeoRecord = ['parent', 'Example', 10, 45, 'P', 'PPLA2', 'a1', 'a2', 'FR', []];
    const district: geo.GeoRecord = ['district', 'Example District', 10.02, 45.02, 'P', 'PPLA3', 'a1', 'a2', 'FR', []];
    const q: geo.PlaceQuery = { name: 'Example', aliases: [], kind: 'city', country: 'FR' };
    expect((await geo.resolveTextPlaces([q], '', async () => [district, parent])).places[0]?.id).toBe('geonames:parent');
    for (const patch of [{ 5: 'PPLA2' }, { 6: 'other' }, { 7: 'other' }, { 7: '' }, { 2: 12 }, { 5: 'PPLC' }]) {
      const result = await geo.resolveTextPlaces([q], '', async () => [parent, { ...district, ...patch }]);
      expect(result.places).toEqual([]); expect(result.unresolved).toEqual(['Example']);
    }
    expect((await geo.resolveTextPlaces([q], '', async () => [{ ...parent, 7: '' }, district])).places).toEqual([]);
  });

  it.each([
    ['上海', 'CN', '1796236', 'PPLA'], ['北京', 'CN', '1816670', 'PPLC'],
    ['天津', 'CN', '1792947', 'PPLA'], ['重庆', 'CN', '1814906', 'PPLA'],
    ['Paris', 'FR', '2988507', 'PPLC'], ['Cambridge', 'GB', '2653941', 'PPLA2'],
  ])('distinguishes the city %s from same-name villages without a place-name whitelist', async (name, country, id, code) => {
    const seat: geo.GeoRecord = [id, name, 120, 30, 'P', code, 'city-region', '', country, []];
    const village: geo.GeoRecord = ['village', name, 100, 25, 'P', 'PPL', 'other-region', '', country, []];
    const admin: geo.GeoRecord = ['province', name, 120, 30, 'A', 'ADM1', 'city-region', '', country, []];
    const q: geo.PlaceQuery = { name, aliases: [], kind: 'city', country };
    const lookup = async () => [village, admin, seat];
    expect((await geo.resolveTextPlaces([q], '', lookup)).places.map(p => p.id)).toEqual([`geonames:${id}`]);
    for (const kind of ['settlement', 'unknown'] as const) {
      expect((await geo.resolveTextPlaces([{ ...q, kind }], '', lookup)).unresolved).toEqual([name]);
    }
  });

  it('does not override region/alias evidence, rank competing cities, or drop non-capital cities', async () => {
    const city: geo.GeoRecord = ['city', 'Town', 120, 30, 'P', 'PPLA', '23', '', 'CN', []];
    const village: geo.GeoRecord = ['village', 'Town', 100, 25, 'P', 'PPL', '29', '', 'CN', []];
    const province: geo.GeoRecord = ['province', 'Yunnan', 100, 25, 'A', 'ADM1', '29', '', 'CN', []];
    const q: geo.PlaceQuery = { name: 'Town', aliases: [], kind: 'city', country: 'CN' };
    expect((await geo.resolveTextPlaces([q], 'Yunnan', async n => n === 'Yunnan' ? [province] : [city, village])).places[0]?.id).toBe('geonames:village');
    expect((await geo.resolveTextPlaces([{ ...q, aliases: ['Village'] }], '', async n => n === 'Village' ? [village] : [city, village])).places[0]?.id).toBe('geonames:village');
    expect((await geo.resolveTextPlaces([q], '', async () => [city, { ...village, 5: 'PPLC' }])).unresolved).toEqual(['Town']);
    expect((await geo.resolveTextPlaces([q], '', async () => [village])).places[0]?.id).toBe('geonames:village');
    expect((await geo.resolveTextPlaces([q], '', async () => [village, { ...village, 0: 'other' }])).unresolved).toEqual(['Town']);
  });

  it('accepts Mount Wutai as a mountain or range and uses aliases or province to disambiguate', async () => {
    const lookup = async (name: string) => name === '山西' ? [shanxi] : name === 'Mount Wutai' ? [wutai] : [wutai, qinghaiWutai];
    for (const kind of ['mountain', 'mountain_range'] as const) {
      for (const [region, aliases] of [['山西', []], ['', ['Mount Wutai']]] as [string, string[]][]) {
        const result = await geo.resolveTextPlaces([{ name: '五台山', country: 'CN', kind, aliases }], region, lookup);
        expect(result.places.map(p => p.id)).toEqual(['geonames:1790956']);
        expect(result.places[0]?.coordinates).toEqual([113.56261, 39.08262]);
      }
    }
    const ambiguous = await geo.resolveTextPlaces([{ name: '五台山', country: 'CN', kind: 'mountain', aliases: [] }], '', lookup);
    expect(ambiguous.places).toEqual([]); expect(ambiguous.unresolved).toEqual(['五台山']);
  });

  it('does not discard conflicting name evidence after a type or province filter removes it', async () => {
    const town: geo.GeoRecord = ['town', 'Town', 113.5, 39, 'P', 'PPL', '24', '', 'CN', []];
    const query: geo.PlaceQuery = { name: '五台山', country: 'CN', kind: 'mountain', aliases: ['another-name'] };
    for (const alias of [town, qinghaiWutai]) {
      const result = await geo.resolveTextPlaces([query], '山西', async name => name === '山西' ? [shanxi] : name === 'another-name' ? [alias] : [wutai]);
      expect(result.places).toEqual([]); expect(result.unresolved).toEqual(['五台山']);
    }
    // A pass name that exists only as a village cannot be replaced by an unrelated translated pass.
    expect((await geo.resolveTextPlaces([{ ...query, kind: 'pass' }], '', async name => name === '五台山' ? [town] : name === 'another-name' ? [pass] : [])).places).toEqual([]);
  });
  it('matches multilingual names globally and intersects aliases without widening matches', async () => {
    const paris: geo.GeoRecord = ['2988507', 'Paris', 2.3488, 48.8534, 'P', 'PPLC', '11', '75', 'FR', [['zh', false, '', '']]];
    const other: geo.GeoRecord = ['other', 'Paris', 3, 47, 'P', 'PPL', '11', '', 'FR', []];
    const us: geo.GeoRecord = ['4717560', 'Paris', -95.5, 33.66, 'P', 'PPL', 'TX', '', 'US', []];
    const lookup = vi.fn(async (name: string, country: string) => country === 'FR' ? name === 'Paris' ? [paris, other, us] : [paris] : [us]);
    const result = await geo.resolveTextPlaces([{ name: '巴黎', aliases: ['Paris'], kind: 'settlement', country: 'FR' }, { name: 'Paris', aliases: [], kind: 'settlement', country: 'US' }], '', lookup);
    expect(result.places.map(p => p.id)).toEqual(['geonames:2988507', 'geonames:4717560']);
    expect(result.unresolved).toEqual([]);
    const conflicting = await geo.resolveTextPlaces([{ name: '巴黎', aliases: ['别处'], kind: 'settlement', country: 'FR' }], '', async n => n === '巴黎' ? [paris] : [other]);
    expect(conflicting.places).toEqual([]);
  });
  it('supports non-city foreign features and labels historical aliases', async () => {
    const river: geo.GeoRecord = ['2638289', 'River Thames', .65, 51.5, 'H', 'STM', 'ENG', '', 'GB', [['zh', false, '', '']]];
    const mountain: geo.GeoRecord = ['3020139', 'Mont Blanc', 6.86, 45.83, 'T', 'MT', '84', '', 'FR', [['zh', false, '', '']]];
    const city: geo.GeoRecord = ['524901', 'Saint Petersburg', 30.3, 59.9, 'P', 'PPLA', '66', '', 'RU', [['zh', true, '1924', '1991']]];
    const result = await geo.resolveTextPlaces([
      { name: '泰晤士河', aliases: [], kind: 'river', country: 'GB' },
      { name: '勃朗峰', aliases: [], kind: 'mountain', country: 'FR' },
      { name: '列宁格勒', aliases: [], kind: 'settlement', country: 'RU' },
    ], '', async n => n === '泰晤士河' ? [river] : n === '勃朗峰' ? [mountain] : [city]);
    expect(result.places).toHaveLength(3);
    expect(result.places[2]?.historicalAlias).toBe(true);
  });
  it('recognizes a volcano as a mountain without selecting same-name hills', async () => {
    const fuji: geo.GeoRecord = ['1864094', 'Fujiyama', 138.73, 35.36, 'T', 'VLC', '', '', 'JP', [['zh', false, '', '']]];
    const hill: geo.GeoRecord = ['8725193', 'Fuji Yama', 139, 36, 'T', 'HLL', '', '', 'JP', []];
    const result = await geo.resolveTextPlaces([{ name: '富士山', aliases: [], kind: 'mountain', country: 'JP' }], '', async () => [fuji, hill]);
    expect(result.places.map(p => p.id)).toEqual(['geonames:1864094']);
  });
  it('keeps state filters and proximity anchors inside the queried country', async () => {
    const state: geo.GeoRecord = ['state', 'State', 0, 0, 'A', 'ADM1', '11', '', 'FR', []];
    const nearbyWrongCountry: geo.GeoRecord = ['anchor', 'Anchor', 0, 0, 'P', 'PPL', '11', '', 'FR', []];
    const a: geo.GeoRecord = ['a', 'Town', 0, .01, 'P', 'PPL', '22', '', 'GB', []];
    const b: geo.GeoRecord = ['b', 'Town', 5, 5, 'P', 'PPL', '22', '', 'GB', []];
    const result = await geo.resolveTextPlaces([{ name: 'Anchor', aliases: [], kind: 'settlement', country: 'FR' }, { name: 'Town', aliases: [], kind: 'settlement', country: 'GB' }], 'State', async n => n === 'State' ? [state] : n === 'Anchor' ? [nearbyWrongCountry] : [a, b]);
    expect(result.unresolved).toEqual(['Town']);
  });
  it('distinguishes passes from settlements and leaves equally plausible places unresolved', async () => {
    expect((await geo.resolveTextPlaces([query], '', async () => [pass, village])).places[0]?.id).toBe('geonames:1798648');
    const uncertain = await geo.resolveTextPlaces([{ ...query, kind: 'unknown' }], '', async () => [pass, village]);
    expect(uncertain.places).toHaveLength(0); expect(uncertain.unresolved).toEqual(['平型关']);
  });
  it('uses unambiguous anchors for nearby villages without inventing missing places', async () => {
    const near: geo.GeoRecord = ['7520534', '小寨', 113.97099, 39.36862, 'P', 'PPL', '24', '', 'CN', []];
    const far: geo.GeoRecord = ['other', '小寨', 110, 30, 'P', 'PPL', '24', '', 'CN', []];
    const result = await geo.resolveTextPlaces([query, { name: '小寨', kind: 'settlement', country: 'CN', aliases: [] }, { name: '未知地点', kind: 'unknown', country: 'CN', aliases: [] }], '', async n => n === '平型关' ? [pass, village] : n === '小寨' ? [near, far] : []);
    expect(result.places.map(p => p.id)).toEqual(['geonames:1798648', 'geonames:7520534']); expect(result.unresolved).toEqual(['未知地点']);
  });
  it('resolves Hawaii across admin, island, and unknown queries using formal state suffixes and ADM1 hierarchy', async () => {
    for (const q of [
      { name: '夏威夷', aliases: ['Hawaii'], kind: 'admin' as const, country: 'US' },
      { name: '夏威夷', aliases: [], kind: 'admin' as const, country: 'US' },
      { name: '夏威夷', aliases: ['Hawaii'], kind: 'unknown' as const, country: 'US' },
      { name: 'Hawaii', aliases: [], kind: 'admin' as const, country: 'US' },
    ]) {
      const result = await geo.resolveTextPlaces([q], '', lookupHawaii);
      expect(result.unresolved).toEqual([]);
      expect(result.places).toMatchObject([{ id: 'geonames:5855797', name: q.name, featureCode: 'ADM1', countryCode: 'US' }]);
    }
    expect((await geo.resolveTextPlaces([{ name: '夏威夷', aliases: ['Hawaii'], kind: 'island', country: 'US' }], '', lookupHawaii)).places[0]?.id).toBe('geonames:5855799');
    expect((await geo.resolveTextPlaces([{ name: '夏威夷', aliases: ['Hawaiian Islands'], kind: 'island', country: 'US' }], '', lookupHawaii)).places[0]?.id).toBe('geonames:5855811');
    expect((await geo.resolveTextPlaces([{ name: '夏威夷', aliases: ['Hawaiian Islands'], kind: 'unknown', country: 'US' }], '', lookupHawaii)).places[0]?.id).toBe('geonames:5855811');
    const countyLookup = async (name: string, country: string) => name === 'Hawaii County' ? [hawaiiIndex['US:hawaii']![1]!] : lookupHawaii(name, country);
    expect((await geo.resolveTextPlaces([{ name: 'Hawaii County', aliases: ['Hawaii'], kind: 'admin', country: 'US' }], '', countyLookup)).places[0]?.id).toBe('geonames:5855765');
    const samePrimaryAdmin: geo.GeoRecord[] = [
      ['adm1', 'Example', 10, 20, 'A', 'ADM1', 'EX', '', 'US', []],
      ['adm2', 'Example', 10.1, 20.1, 'A', 'ADM2', 'EX', '001', 'US', []],
    ];
    expect((await geo.resolveTextPlaces([{ name: 'Example', aliases: [], kind: 'admin', country: 'US' }], '', async () => samePrimaryAdmin)).unresolved).toEqual(['Example']);
    const otherStateCounty: geo.GeoRecord[] = [
      ['adm1', 'Example', 10, 20, 'A', 'ADM1', 'EX', '', 'US', []],
      ['adm2', 'Example County', 15, 25, 'A', 'ADM2', 'OT', '001', 'US', []],
    ];
    expect((await geo.resolveTextPlaces([{ name: 'Example', aliases: [], kind: 'admin', country: 'US' }], '', async () => otherStateCounty)).unresolved).toEqual(['Example']);
  });
  it('supports formal Japanese prefecture/region suffixes and island atolls while keeping unknown city/state names ambiguous', async () => {
    const okinawaRows: Record<string, geo.GeoRecord[]> = {
      'JP:冲绳县': [['1854345', 'Okinawa', 127.93333, 26.5, 'A', 'ADM1', '47', '', 'JP', [['zh-Hans', false, '', '']]]],
      'JP:okinawa': [
        ['1854343', 'Okinawa Shotō', 128.04364, 26.69311, 'T', 'ISLS', '47', '', 'JP', []],
        ['1854345', 'Okinawa', 127.93333, 26.5, 'A', 'ADM1', '47', '', 'JP', []],
        ['1854346', 'Okinawa', 127.94581, 26.50687, 'T', 'ISL', '47', '1858371', 'JP', []],
        ['1894616', 'Okinawa', 127.80139, 26.33583, 'P', 'PPLA2', '47', '1854344', 'JP', []],
      ],
      'UM:midway': [
        ['5854941', 'Midway Atoll National Wildlife Refuge', -177.389, 28.228, 'L', 'RESW', '300', '', 'UM', []],
        ['5854942', 'Midway Atoll', -177.36989, 28.23164, 'T', 'ATOL', '300', '', 'UM', []],
        ['11695313', 'Midway', -177.37515, 28.21222, 'P', 'PPL', '300', '', 'UM', []],
      ],
      'US:honolulu': [
        ['5856195', 'Honolulu', -157.85833, 21.30694, 'P', 'PPLA', 'HI', '003', 'US', []],
        ['other-honolulu', 'Honolulu', -90, 35, 'P', 'PPL', 'AL', '', 'US', []],
      ],
    };
    const lookup = async (name: string, country: string) => okinawaRows[`${country}:${geo.normalizePlace(name)}`] ?? lookupHawaii(name, country);
    expect((await geo.resolveTextPlaces([{ name: '冲绳', aliases: ['Okinawa'], kind: 'admin', country: 'JP' }], '', lookup)).places[0]?.id).toBe('geonames:1854345');
    // Okinawa has a same-name city (PPLA2), so an ambiguous unknown query must not guess the prefecture.
    expect((await geo.resolveTextPlaces([{ name: '冲绳', aliases: ['Okinawa'], kind: 'unknown', country: 'JP' }], '', lookup)).unresolved).toEqual(['冲绳']);
    expect((await geo.resolveTextPlaces([{ name: '中途岛', aliases: ['Midway'], kind: 'island', country: 'UM' }], '', lookup)).places[0]?.id).toBe('geonames:5854942');
    expect((await geo.resolveTextPlaces([{ name: '檀香山', aliases: ['Honolulu'], kind: 'city', country: 'US' }], '夏威夷', lookup)).places[0]?.id).toBe('geonames:5856195');
  });

  it('resolves harbor_bay features without confusing nearby settlements, prisons, channels, or multi-state homonyms', async () => {
    expect((await geo.resolveTextPlaces([{ name: '珍珠港', aliases: ['Pearl Harbor'], kind: 'harbor_bay', country: 'US' }], '', lookupHarbors)).unresolved).toEqual(['珍珠港']);
    expect((await geo.resolveTextPlaces([{ name: '珍珠港', aliases: ['Pearl Harbor'], kind: 'harbor_bay', country: 'US' }], '夏威夷', lookupHarbors)).places[0]?.id).toBe('geonames:5852289');
    expect((await geo.resolveTextPlaces([
      { name: '檀香山', aliases: ['Honolulu'], kind: 'city', country: 'US' },
      { name: '珍珠港', aliases: ['Pearl Harbor'], kind: 'harbor_bay', country: 'US' },
    ], '', lookupHarbors)).places.map(p => p.id)).toEqual(['geonames:5856195', 'geonames:5852289']);
    expect((await geo.resolveTextPlaces([{ name: '波士顿港', aliases: ['Boston Harbor'], kind: 'harbor_bay', country: 'US' }], '', lookupHarbors)).places[0]?.id).toBe('geonames:4930983');
    expect((await geo.resolveTextPlaces([{ name: '关塔那摩湾', aliases: ['Guantanamo Bay'], kind: 'harbor_bay', country: 'CU' }], '', lookupHarbors)).places[0]?.id).toBe('geonames:3557688');

    const harborCases: [string, string[], string, string][] = [
      ['东京湾', ['Tokyo Bay'], 'JP', 'geonames:1850143'],
      ['旧金山湾', ['San Francisco Bay'], 'US', 'geonames:5391961'],
      ['斯卡帕湾', ['Scapa Flow'], 'GB', 'geonames:2638425'],
      ['波斯湾', ['Persian Gulf'], 'IR', 'geonames:6915989'],
      ['洛杉矶港', ['Port of Los Angeles'], 'US', 'geonames:5384364'],
      ['鹿特丹港', ['Port of Rotterdam'], 'NL', 'geonames:12196376'],
      ['悉尼港', [], 'AU', 'geonames:2162486'],
      ['Sydney Harbour', [], 'AU', 'geonames:2147710'],
    ];
    for (const [name, aliases, country, id] of harborCases) {
      expect((await geo.resolveTextPlaces([{ name, aliases, kind: 'harbor_bay', country }], '', lookupHarbors)).places[0]?.id).toBe(id);
    }

    const portRows: Record<string, geo.GeoRecord[]> = {
      'NL:portofrotterdam': [
        ...harborIndex['NL:portofrotterdam']!,
        ['9900001', 'Rotterdam Port', 4.4, 51.9, 'S', 'PRT', '', '', 'NL', []],
      ],
      'BE:portofantwerp': [
        ['9900002', 'Port of Antwerp', 4.35, 51.26, 'L', 'PRT', '', '', 'BE', []],
      ],
    };
    const lookupPorts = async (name: string, country: string) => portRows[`${country}:${geo.normalizePlace(name)}`] ?? [];
    expect((await geo.resolveTextPlaces([{ name: '鹿特丹港', aliases: ['Port of Rotterdam'], kind: 'harbor_bay', country: 'NL' }], '', lookupPorts)).places[0]?.id).toBe('geonames:12196376');
    expect((await geo.resolveTextPlaces([{ name: '安特卫普港', aliases: ['Port of Antwerp'], kind: 'harbor_bay', country: 'BE' }], '', lookupPorts)).places[0]?.id).toBe('geonames:9900002');
  });

  it('resolves Guam and island territories across Han script splits and top-level polity records while blocking non-island admin fallbacks', async () => {
    // GU:关岛 only hits A/PCLD while GU:關島 holds T/ISL; kind-aware Han fallback finds the physical island,
    // including when the model supplies whole-territory region="关岛"/"Guam" or narrows unknown with "Guam Island".
    for (const region of ['', '关岛', 'Guam']) {
      for (const aliases of [[], ['Guam'], ['Guam Island'], ['Guam', 'Guam Island']]) {
        const result = await geo.resolveTextPlaces([{ name: '关岛', aliases, kind: 'island', country: 'GU' }], region, lookupIslandTerritories);
        expect(result.unresolved, `GU/island/${region}/${aliases.join(',')}`).toEqual([]);
        expect(result.places).toMatchObject([{ id: 'geonames:4043542', featureCode: 'ISL', countryCode: 'GU' }]);
      }
    }
    for (const aliases of [['Guam Island'], ['Guam', 'Guam Island']]) {
      const unknownIsland = await geo.resolveTextPlaces([{ name: '关岛', aliases, kind: 'unknown', country: 'GU' }], '', lookupIslandTerritories);
      expect(unknownIsland.unresolved).toEqual([]);
      expect(unknownIsland.places).toMatchObject([{ id: 'geonames:4043542', featureCode: 'ISL', countryCode: 'GU' }]);
      // Explicit admin contradicts a physical-island-only alias and must stay unresolved.
      expect((await geo.resolveTextPlaces([{ name: '关岛', aliases, kind: 'admin', country: 'GU' }], '', lookupIslandTerritories)).unresolved).toEqual(['关岛']);
    }
    // Under administering country code US (from cc2), no T/ISL exists; fall back to the unique A/PCLD record.
    for (const region of ['', '关岛', 'Guam']) {
      for (const aliases of [[], ['Guam'], ['Guam Island'], ['Guam', 'Guam Island']]) {
        const result = await geo.resolveTextPlaces([{ name: '关岛', aliases, kind: 'island', country: 'US' }], region, lookupIslandTerritories);
        expect(result.unresolved, `US/island/${region}/${aliases.join(',')}`).toEqual([]);
        expect(result.places).toMatchObject([{ id: 'geonames:4043988', featureCode: 'PCLD', countryCode: 'US' }]);
      }
    }
    for (const country of ['GU', 'US']) {
      for (const kind of ['admin', 'unknown'] as const) {
        for (const region of ['', '关岛', 'Guam']) {
          const result = await geo.resolveTextPlaces([{ name: '关岛', aliases: ['Guam'], kind, country }], region, lookupIslandTerritories);
          expect(result.places[0]?.id).toBe('geonames:4043988');
        }
      }
    }

    const islandTerritoryCases: [string, string[], string, string, string][] = [
      ['威克岛', ['Wake Island'], 'UM', 'geonames:4041685', 'ADM1'],
      ['威克岛', [], 'UM', 'geonames:4041685', 'ADM1'],
      ['威克岛', ['Wake Island'], 'US', 'geonames:4041685', 'ADM1'],
      ['格陵兰', ['Greenland'], 'GL', 'geonames:3425505', 'PCLD'],
      ['格陵兰', ['Greenland'], 'DK', 'geonames:3425505', 'PCLD'],
      ['冰岛', ['Iceland'], 'IS', 'geonames:2629691', 'PCLI'],
      ['马绍尔群岛', ['Marshall Islands'], 'MH', 'geonames:2080185', 'PCLF'],
      ['马绍尔群岛', [], 'US', 'geonames:2080185', 'PCLF'],
      ['所罗门群岛', [], 'SB', 'geonames:2103350', 'PCLI'],
      ['福克兰群岛', [], 'FK', 'geonames:3474414', 'PCLD'],
      ['福克兰群岛', [], 'GB', 'geonames:3474414', 'PCLD'],
      ['波多黎各', [], 'PR', 'geonames:4566967', 'ISL'],
      ['波多黎各', [], 'US', 'geonames:4566966', 'PCLD'],
      ['西西里岛', ['Sicily'], 'IT', 'geonames:2523119', 'ADM1'],
      ['巴厘岛', ['Bali'], 'ID', 'geonames:1650535', 'ADM1'],
    ];
    for (const [name, aliases, country, id, featureCode] of islandTerritoryCases) {
      const result = await geo.resolveTextPlaces([{ name, aliases, kind: 'island', country }], '', lookupIslandTerritories);
      expect(result.unresolved).toEqual([]);
      expect(result.places).toMatchObject([{ id, featureCode, countryCode: country }]);
    }

    // Region and conflicting-alias constraints still apply to the territory fallback.
    expect((await geo.resolveTextPlaces([{ name: '关岛', aliases: ['Guam'], kind: 'island', country: 'US' }], 'California', lookupIslandTerritories)).unresolved).toEqual(['关岛']);
    const conflictLookup = async (name: string, country: string) => name === 'OtherPlace'
      ? [['9999999', 'Other', 144.8, 13.5, 'T', 'ISL', '00', '', country, []] as geo.GeoRecord]
      : lookupIslandTerritories(name, country);
    expect((await geo.resolveTextPlaces([{ name: '关岛', aliases: ['OtherPlace'], kind: 'island', country: 'GU' }], '', conflictLookup)).unresolved).toEqual(['关岛']);

    // Non-island countries, inland provinces, lower-level ADM2/3, and competing polities must remain unresolved for kind='island'.
    const negativeRows: Record<string, geo.GeoRecord[]> = {
      'FR:法国': [['3017382', 'France', 2.0, 46.0, 'A', 'PCLI', '00', '', 'FR', [['zh', false, '', '']]]],
      'CN:山西': [shanxi],
      'CN:青岛': [
        ['1797928', 'Qingdao Shi', 120.38, 36.07, 'A', 'ADM2', '25', '3702', 'CN', [['zh', false, '', '']]],
        ['1797929', 'Qingdao', 120.38, 36.07, 'P', 'PPLA2', '25', '3702', 'CN', [['zh', false, '', '']]],
      ],
      'CN:changxing': [['1815583', 'Changxing Xian', 119.9, 31.0, 'A', 'ADM3', '02', '3305', 'CN', []]],
      'XX:双岛': [
        ['a1', 'Island Alpha', 10, 10, 'A', 'ADM1', '01', '', 'XX', []],
        ['a2', 'Island Beta', 20, 20, 'A', 'ADM1', '02', '', 'XX', []],
      ],
    };
    const negativeLookup = async (name: string, country: string) => negativeRows[`${country}:${geo.normalizePlace(name)}`] ?? lookupHan(name, country);
    expect((await geo.resolveTextPlaces([{ name: '法国', aliases: [], kind: 'island', country: 'FR' }], '', negativeLookup)).unresolved).toEqual(['法国']);
    expect((await geo.resolveTextPlaces([{ name: '山西', aliases: [], kind: 'island', country: 'CN' }], '', negativeLookup)).unresolved).toEqual(['山西']);
    expect((await geo.resolveTextPlaces([{ name: '河内', aliases: ['Hanoi'], kind: 'island', country: 'VN' }], '', negativeLookup)).unresolved).toEqual(['河内']);
    expect((await geo.resolveTextPlaces([{ name: '青岛', aliases: [], kind: 'island', country: 'CN' }], '', negativeLookup)).unresolved).toEqual(['青岛']);
    expect((await geo.resolveTextPlaces([{ name: '长兴岛', aliases: ['Changxing'], kind: 'island', country: 'CN' }], '', negativeLookup)).unresolved).toEqual(['长兴岛']);
    expect((await geo.resolveTextPlaces([{ name: '双岛', aliases: [], kind: 'island', country: 'XX' }], '', negativeLookup)).unresolved).toEqual(['双岛']);

    // Kind-aware Han fallback also works for non-island kinds while enforcing strict uniqueness on converted hits.
    const crossScriptCity: Record<string, geo.GeoRecord[]> = {
      'VN:关城': [['admin-only', 'Quan', 105, 21, 'A', 'ADM1', '01', '', 'VN', []]],
      'VN:關城': [['city-hit', 'Quan', 105, 21, 'P', 'PPLA', '01', '', 'VN', []]],
      'VN:双关': [['admin-only', 'Double', 105, 21, 'A', 'ADM1', '01', '', 'VN', []]],
      'VN:雙關': [
        ['city-1', 'Double One', 105, 21, 'P', 'PPLA', '01', '', 'VN', []],
        ['city-2', 'Double Two', 106, 20, 'P', 'PPLA', '02', '', 'VN', []],
      ],
    };
    const crossLookup = async (name: string, country: string) => crossScriptCity[`${country}:${geo.normalizePlace(name)}`] ?? [];
    expect((await geo.resolveTextPlaces([{ name: '关城', aliases: [], kind: 'city', country: 'VN' }], '', crossLookup)).places[0]?.id).toBe('geonames:city-hit');
    expect((await geo.resolveTextPlaces([{ name: '双关', aliases: [], kind: 'city', country: 'VN' }], '', crossLookup)).unresolved).toEqual(['双关']);
  });

  it('resolves Taiwan, top-level polities, toponym 台/臺 variants, corroborated islands, and guarded CN sub-territories', async () => {
    // Taiwan across TW and CN, admin/island/unknown, with/without aliases, with/without whole-polity region="台湾", and all Han variants.
    for (const country of ['TW', 'CN']) {
      for (const name of ['台湾', '台灣', '臺灣']) {
        for (const aliases of [[], ['Taiwan']]) {
          for (const region of ['', '台湾']) {
            for (const kind of ['admin', 'unknown'] as const) {
              const result = await geo.resolveTextPlaces([{ name, aliases, kind, country }], region, lookupPolityAndTaiwan);
              expect(result.unresolved, `${country}/${name}/${kind}/${region}`).toEqual([]);
              // Exact TW:臺灣 matches physical T/ISL (1668285) directly when kind='unknown'; admin and 台湾/台灣 resolve to A/PCLI (1668284).
              const expected = name === '臺灣' && kind === 'unknown'
                ? { id: 'geonames:1668285', featureCode: 'ISL', countryCode: 'TW' }
                : { id: 'geonames:1668284', featureCode: 'PCLI', countryCode: 'TW' };
              expect(result.places).toMatchObject([expected]);
            }
            const island = await geo.resolveTextPlaces([{ name, aliases, kind: 'island', country }], region, lookupPolityAndTaiwan);
            expect(island.unresolved, `${country}/${name}/island/${region}`).toEqual([]);
            expect(island.places).toMatchObject([{ id: 'geonames:1668285', featureCode: 'ISL', countryCode: 'TW' }]);
          }
        }
      }
    }
    // Whole-polity region="台湾" must not exclude Kaohsiung (adm1='02'), and 台→臺 resolves Taichung Port directly.
    expect((await geo.resolveTextPlaces([{ name: '高雄', aliases: ['Kaohsiung'], kind: 'city', country: 'TW' }], '台湾', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1673820');
    expect((await geo.resolveTextPlaces([{ name: '台中港', aliases: [], kind: 'harbor_bay', country: 'TW' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1668395');
    for (const country of ['TW', 'CN']) {
      expect((await geo.resolveTextPlaces([{ name: '台湾岛', aliases: ['Taiwan'], kind: 'island', country }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1668285');
    }

    // Guarded CN -> TW/HK/MO fallback handles capitals and polity islands when model emits country='CN'.
    expect((await geo.resolveTextPlaces([{ name: '台北', aliases: ['Taipei'], kind: 'city', country: 'CN' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1668341');
    expect((await geo.resolveTextPlaces([{ name: '香港', aliases: ['Hong Kong'], kind: 'city', country: 'CN' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1819729');
    expect((await geo.resolveTextPlaces([{ name: '香港岛', aliases: ['Hong Kong Island'], kind: 'island', country: 'CN' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1819727');
    expect((await geo.resolveTextPlaces([{ name: '澳门', aliases: ['Macau'], kind: 'city', country: 'CN' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1821274');

    // Top-level polities sharing names with subordinate ADM1/ADM1H resolve to the top-level polity.
    expect((await geo.resolveTextPlaces([{ name: '墨西哥', aliases: ['Mexico'], kind: 'admin', country: 'MX' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:3996063');
    expect((await geo.resolveTextPlaces([{ name: 'Luxembourg', aliases: [], kind: 'admin', country: 'LU' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:2960313');
    expect((await geo.resolveTextPlaces([{ name: 'Macau', aliases: [], kind: 'admin', country: 'MO' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:1821275');
    expect((await geo.resolveTextPlaces([{ name: 'Martinique', aliases: [], kind: 'admin', country: 'MQ' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:3570311');
    expect((await geo.resolveTextPlaces([{ name: 'Martinique', aliases: [], kind: 'island', country: 'MQ' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:3570311');

    // Island polities without "岛/Island" in their name resolve when an intersecting alias corroborates a top-level T/ISL*.
    expect((await geo.resolveTextPlaces([{ name: '古巴', aliases: ['Cuba'], kind: 'island', country: 'CU' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:3562981');
    expect((await geo.resolveTextPlaces([{ name: '西西里', aliases: ['Sicily'], kind: 'island', country: 'IT' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:2523119');
    expect((await geo.resolveTextPlaces([{ name: '塔斯马尼亚', aliases: ['Tasmania'], kind: 'island', country: 'AU' }], '', lookupPolityAndTaiwan)).places[0]?.id).toBe('geonames:2147291');

    // Negative / safety boundaries: no ADM2 mis-pins, no local-islet corroboration, no mainland/alias bleed into TW/HK/MO, and no collapsing explicit subnational admin queries.
    expect((await geo.resolveTextPlaces([{ name: '台湾省', aliases: ['Taiwan'], kind: 'admin', country: 'TW' }], '', lookupPolityAndTaiwan)).unresolved).toEqual(['台湾省']);
    expect((await geo.resolveTextPlaces([{ name: '挪威', aliases: ['Norge'], kind: 'island', country: 'NO' }], '', lookupPolityAndTaiwan)).unresolved).toEqual(['挪威']);
    expect((await geo.resolveTextPlaces([{ name: '马槽', aliases: ['Macao'], kind: 'city', country: 'CN' }], '', lookupPolityAndTaiwan)).unresolved).toEqual(['马槽']);
    expect((await geo.resolveTextPlaces([{ name: '马槽', aliases: ['Macao'], kind: 'settlement', country: 'CN' }], '', lookupPolityAndTaiwan)).unresolved).toEqual(['马槽']);
    expect((await geo.resolveTextPlaces([{ name: '大利', aliases: [], kind: 'island', country: 'CN' }], '', lookupPolityAndTaiwan)).unresolved).toEqual(['大利']);
    expect((await geo.resolveTextPlaces([{ name: '台湾', aliases: ['Taiwan'], kind: 'admin', country: 'CN' }], '四川', lookupPolityAndTaiwan)).unresolved).toEqual(['台湾']);
    expect((await geo.resolveTextPlaces([{ name: '台湾', aliases: ['Taiwan'], kind: 'admin', country: 'CN' }], '不存在省', lookupPolityAndTaiwan)).unresolved).toEqual(['台湾']);
    expect((await geo.resolveTextPlaces([{ name: '墨西哥州', aliases: ['State of Mexico', 'Mexico'], kind: 'admin', country: 'MX' }], '', lookupPolityAndTaiwan)).unresolved).toEqual(['墨西哥州']);
  });

  it('resolves Incheon and global cities across formal Han city suffixes and same-name ADM1/ADM2 seat bridges', async () => {
    // Incheon (KR): bare 仁川 only hits A/ADM1 while P/PPLA holds 仁川广域市; works across modern/historical aliases and regions.
    for (const region of ['', '仁川', 'Incheon']) {
      for (const aliases of [[], ['Incheon'], ['Inchon'], ['Incheon', 'Inchon']]) {
        const result = await geo.resolveTextPlaces([{ name: '仁川', aliases, kind: 'city', country: 'KR' }], region, lookupFormalCities);
        expect(result.unresolved, `KR/仁川/city/${region}/${aliases.join(',')}`).toEqual([]);
        expect(result.places).toMatchObject([{ id: 'geonames:1843564', featureCode: 'PPLA', countryCode: 'KR', coordinates: [126.70515, 37.45646] }]);
      }
    }
    for (const aliases of [['Inchon'], ['Incheon', 'Inchon']]) {
      const unknownInchon = await geo.resolveTextPlaces([{ name: '仁川', aliases, kind: 'unknown', country: 'KR' }], '', lookupFormalCities);
      expect(unknownInchon.places).toMatchObject([{ id: 'geonames:1843564', featureCode: 'PPLA', countryCode: 'KR' }]);
    }
    expect((await geo.resolveTextPlaces([{ name: '仁川', aliases: ['Incheon'], kind: 'admin', country: 'KR' }], '', lookupFormalCities)).places[0]?.id).toBe('geonames:1843561');

    // Other international cities indexed only under 市 / 广域市 (including Korean War cities and Han script fallback).
    const formalCityCases: [string, string[], string, string, string][] = [
      ['大田', ['Daejeon'], 'KR', 'geonames:1835235', 'PPLA'],
      ['大田', ['Taejon'], 'KR', 'geonames:1835235', 'PPLA'],
      ['大田', [], 'KR', 'geonames:1835235', 'PPLA'],
      ['大邱', ['Daegu'], 'KR', 'geonames:1835329', 'PPLA'],
      ['大邱', [], 'KR', 'geonames:1835329', 'PPLA'],
      ['水原', ['Suwon'], 'KR', 'geonames:1835553', 'PPLA'],
      ['水原', [], 'KR', 'geonames:1835553', 'PPLA'],
      ['清州', ['Cheongju'], 'KR', 'geonames:1845604', 'PPLA'],
      ['元山', ['Wonsan'], 'KP', 'geonames:1866923', 'PPLA'],
      ['元山', [], 'KP', 'geonames:1866923', 'PPLA'],
      ['咸兴', ['Hamhung'], 'KP', 'geonames:1877449', 'PPLA'],
      ['咸兴', [], 'KP', 'geonames:1877449', 'PPLA'],
      ['清津', ['Chongjin'], 'KP', 'geonames:2044757', 'PPLA'],
      ['海防', ['Haiphong'], 'VN', 'geonames:1581298', 'PPLA'],
      ['桃园', ['Taoyuan'], 'TW', 'geonames:6696918', 'PPLA2'],
      ['达沃', ['Davao'], 'PH', 'geonames:1715348', 'PPLA'],
      ['魁北克', ['Quebec'], 'CA', 'geonames:6325494', 'PPLA'],
      // No 埃里温市 in GeoNames: bridges same-canonical-name Yerevan A/ADM1 -> P/PPLC in adm1=11.
      ['埃里温', ['Yerevan'], 'AM', 'geonames:616052', 'PPLC'],
      ['埃里温', [], 'AM', 'geonames:616052', 'PPLC'],
    ];
    for (const [name, aliases, country, id, featureCode] of formalCityCases) {
      const result = await geo.resolveTextPlaces([{ name, aliases, kind: 'city', country }], '', lookupFormalCities);
      expect(result.unresolved, `${country}/${name}/${aliases.join(',')}`).toEqual([]);
      expect(result.places).toMatchObject([{ id, featureCode, countryCode: country }]);
    }

    // Settlement queries are never rewritten into formal municipal cities (Wonsan village stays village; Incheon settlement stays unresolved).
    expect((await geo.resolveTextPlaces([{ name: '元山', aliases: [], kind: 'settlement', country: 'KP' }], '', lookupFormalCities)).places[0]?.id).toBe('geonames:1866922');
    expect((await geo.resolveTextPlaces([{ name: '仁川', aliases: ['Incheon'], kind: 'settlement', country: 'KR' }], '', lookupFormalCities)).unresolved).toEqual(['仁川']);

    // Negative / safety boundaries: wrong region, conflicting alias, inland province, ADM1->PPLA2 mismatch, and explicit province suffix.
    expect((await geo.resolveTextPlaces([{ name: '仁川', aliases: ['Incheon'], kind: 'city', country: 'KR' }], '釜山', lookupFormalCities)).unresolved).toEqual(['仁川']);
    const conflictLookup = async (name: string, country: string) => name === 'OtherCity'
      ? [['9999998', 'OtherCity', 127, 37, 'P', 'PPLA', '12', '', country, []] as geo.GeoRecord]
      : lookupFormalCities(name, country);
    expect((await geo.resolveTextPlaces([{ name: '仁川', aliases: ['OtherCity'], kind: 'city', country: 'KR' }], '', conflictLookup)).unresolved).toEqual(['仁川']);
    expect((await geo.resolveTextPlaces([{ name: '埃里温', aliases: ['OtherCity'], kind: 'city', country: 'AM' }], '', conflictLookup)).unresolved).toEqual(['埃里温']);
    expect((await geo.resolveTextPlaces([{ name: '埃里温省', aliases: ['Yerevan'], kind: 'city', country: 'AM' }], '', lookupFormalCities)).unresolved).toEqual(['埃里温省']);
    expect((await geo.resolveTextPlaces([{ name: '山西', aliases: ['Shanxi'], kind: 'city', country: 'CN' }], '', lookupFormalCities)).unresolved).toEqual(['山西']);
    expect((await geo.resolveTextPlaces([{ name: '冲绳', aliases: ['Okinawa'], kind: 'city', country: 'JP' }], '', lookupFormalCities)).unresolved).toEqual(['冲绳']);
  });

  it('disambiguates per-place regions independently within the same country and normalizes minor LLM output slips', async () => {
    const multiStateLookup = async (name: string, country: string) => {
      const hit = await lookupHarbors(name, country);
      return hit.length ? hit : lookupIslandTerritories(name, country);
    };
    // Pearl Harbor (HI) + San Francisco Bay (CA) in one multi-state US passage with empty top-level region.
    const multi = await geo.resolveTextPlaces([
      { name: '珍珠港', aliases: ['Pearl Harbor'], kind: 'harbor_bay', country: 'US', region: 'Hawaii' },
      { name: '旧金山湾', aliases: ['San Francisco Bay'], kind: 'harbor_bay', country: 'US', region: 'California' },
    ], '', multiStateLookup);
    expect(multi.unresolved).toEqual([]);
    expect(multi.places.map(p => p.id)).toEqual(['geonames:5852289', 'geonames:5391961']);

    // Per-place Chinese state name ("夏威夷") also resolves via ADM1 suffix fallback, while missing region stays unresolved.
    expect((await geo.resolveTextPlaces([{ name: '珍珠港', aliases: ['Pearl Harbor'], kind: 'harbor_bay', country: 'US', region: '夏威夷' }], '', multiStateLookup)).places[0]?.id).toBe('geonames:5852289');
    expect((await geo.resolveTextPlaces([{ name: '珍珠港', aliases: ['Pearl Harbor'], kind: 'harbor_bay', country: 'US' }], '', multiStateLookup)).unresolved).toEqual(['珍珠港']);

    // Parser tolerates code fences, null optionals, synonym/unknown kinds, >2 aliases, and invalid-country entries, while failing closed on malformed payloads.
    const parsed = parseTextPlacesResponse('```json\n{"title":"日军偷袭珍珠港","period":null,"region":null,"places":[{"name":"太平洋","aliases":[],"kind":"ocean","country":""},{"name":"珍珠港","aliases":["Pearl Harbor","","Puuloa","Third"],"kind":"naval_harbor","country":"us","region":"Hawaii"},{"name":"某基地","aliases":[],"kind":"military_base","country":"US"}]}\n```');
    expect(parsed).toEqual({
      title: '日军偷袭珍珠港', period: '', region: '',
      places: [
        { name: '珍珠港', aliases: ['Pearl Harbor', 'Puuloa'], kind: 'harbor_bay', country: 'US', region: 'Hawaii' },
        { name: '某基地', aliases: [], kind: 'unknown', country: 'US' },
      ],
    });
    expect(() => parseTextPlacesResponse('not json')).toThrow();
    expect(() => parseTextPlacesResponse('{"title":"x"}')).toThrow();
    expect(() => parseTextPlacesResponse('[]')).toThrow();
  });

  it('resolves KP/KR places across Hangul dueum, RR/MR Romanization, cross-script alias unions, ADM4 fallbacks, and mutual co-location', async () => {
    // Handles both NFC and NFKD Hangul inputs (matching normalizePlace output) and Korean Romanization rules.
    expect(korean.hangulLookupVariants(geo.normalizePlace('삼소리'))).toContain('samsori');
    expect(korean.hangulLookupVariants(geo.normalizePlace('룡원리'))).toEqual(
      expect.arrayContaining(['용원리', '룡원리', 'yongwonni', 'yongwolli', 'yongwonri', 'ryongwonni']),
    );
    expect(korean.hangulLookupVariants(geo.normalizePlace('구만리'))).toEqual(
      expect.arrayContaining(['구만리', 'kumanni', 'kumalli', 'gumalli', 'gumanri']),
    );
    expect(korean.koreanLatinFallbacks('yongwonri')).toContain('yongwonni');
    expect(korean.koreanLatinFallbacks('ryongwonni')).toContain('yongwonni');
    expect(korean.koreanLatinFallbacks('gumanri')).toEqual(expect.arrayContaining(['kumanni', 'kumalli', 'gumalli']));
    expect(korean.koreanLatinFallbacks('kumanni')).toContain('kumalli');
    expect(korean.koreanLatinFallbacks('gachangri')).toContain('kachangni');
    expect(korean.koreanLatinFallbacks('hoengseong')).toContain('hoengsong');
    expect(korean.koreanLatinFallbacks('pyeonggang')).toContain('pyonggang');
    expect(korean.koreanLatinFallbacks('bugokri')).toContain('pugongni');
    expect(korean.latinToMcCune('gapri')).toBe('kamni');
    expect(korean.areCrossScriptKoreanEquivalents('삼소리', 'Samso-ri', geo.normalizePlace)).toBe(true);
    expect(korean.areCrossScriptKoreanEquivalents('룡원리', 'Yongwon-ni', geo.normalizePlace)).toBe(true);
    expect(korean.areCrossScriptKoreanEquivalents('구만리', 'Kuman-ni', geo.normalizePlace)).toBe(true);
    expect(korean.areCrossScriptKoreanEquivalents('구만리', 'Kumal-li', geo.normalizePlace)).toBe(true);
    expect(korean.areCrossScriptKoreanEquivalents('용원리', 'Pyongyang', geo.normalizePlace)).toBe(false);

    // Samso-ri + Yongwon-ni mutually disambiguate across Hangul+Latin, NK dueum Hangul, Hangul-only, and RR-only aliases.
    for (const [samAliases, yongAliases] of [
      [['삼소리', 'Samso-ri'], ['용원리', 'Yongwon-ni']],
      [['삼소리', 'Samso-ri'], ['룡원리', 'Ryongwon-ni']],
      [['삼소리'], ['룡원리']],
      [['Samsori'], ['Yongwon-ri']],
      [['Samsori'], ['Ryongwon-ni']],
    ] as [string[], string[]][]) {
      const pair = await geo.resolveTextPlaces([
        { name: '三所里', aliases: samAliases, kind: 'settlement', country: 'KP' },
        { name: '龙源里', aliases: yongAliases, kind: 'settlement', country: 'KP' },
      ], '', lookupKorean);
      expect(pair.unresolved, `${samAliases.join('/')} + ${yongAliases.join('/')}`).toEqual([]);
      expect(pair.places.map(p => p.id)).toEqual(['geonames:1868786', 'geonames:1866045']);
    }

    // Korean settlement & city cases from the verified GeoNames snapshot.
    const directCases: [geo.PlaceQuery, string, string][] = [
      [{ name: '军隅里', aliases: ['군우리', 'Kunuri'], kind: 'settlement', country: 'KP' }, 'geonames:1875175', 'PPL'],
      [{ name: '军隅里', aliases: ['Gunuri'], kind: 'settlement', country: 'KP' }, 'geonames:1875175', 'PPL'],
      [{ name: '下碣隅里', aliases: ['하갈우리', 'Hagaru-ri'], kind: 'settlement', country: 'KP' }, 'geonames:2044294', 'PPL'],
      [{ name: '柳潭里', aliases: ['류담리', 'Yudam-ni'], kind: 'settlement', country: 'KP' }, 'geonames:2044460', 'PPL'],
      [{ name: '古土里', aliases: ['고토리', 'Koto-ri'], kind: 'settlement', country: 'KP' }, 'geonames:2043297', 'PPL'],
      [{ name: '苏民里', aliases: ['소민리', 'Somin-ri'], kind: 'settlement', country: 'KP' }, 'geonames:1869780', 'PPL'],
      [{ name: '平康', aliases: ['Pyeonggang'], kind: 'city', country: 'KP' }, 'geonames:1871927', 'PPL'],
      [{ name: '平康郡', aliases: ['Pyeonggang'], kind: 'admin', country: 'KP' }, 'geonames:1871928', 'ADM2'],
      [{ name: '价川', aliases: ['개천', 'Kaechon'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['개천'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['Kaechon'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['Gaecheon'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['개천시', 'Kaechon'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['개천', 'Kaechon-si'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['개천시'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['Kaechon-si'], kind: 'city', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['개천', 'Kaechon'], kind: 'settlement', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['개천', 'Kaechon'], kind: 'unknown', country: 'KP' }, 'geonames:1876401', 'PPL'],
      [{ name: '价川', aliases: ['개천', 'Kaechon'], kind: 'admin', country: 'KP' }, 'geonames:1876403', 'ADM2'],
      [{ name: '横城', aliases: ['Hoengseong'], kind: 'settlement', country: 'KR' }, 'geonames:1844240', 'PPL'],
      [{ name: '砥平里', aliases: ['지평리', 'Jipyeong-ni'], kind: 'settlement', country: 'KR' }, 'geonames:1845998', 'PPL'],
      [{ name: '下珍富里', aliases: ['하진부리', 'Hajinbu-ri'], kind: 'settlement', country: 'KR' }, 'geonames:1844641', 'PPL'],
      [{ name: '长津湖', aliases: ['장진호', 'Changjin-ho'], kind: 'unknown', country: 'KP' }, 'geonames:2045124', 'RSV'],
      // ADM4 fallback when no P/PPL row exists for a Korean -ri settlement (진부리).
      [{ name: '珍富里', aliases: ['Jinbu-ri'], kind: 'settlement', country: 'KR' }, 'geonames:9640537', 'ADM4'],
    ];
    for (const [q, expectedId, expectedCode] of directCases) {
      const res = await geo.resolveTextPlaces([q], '', lookupKorean);
      expect(res.unresolved, q.name).toEqual([]);
      expect(res.places).toMatchObject([{ id: expectedId, featureCode: expectedCode }]);
    }

    // Hangul 진흥리 expands to chinhungni so 古土里 anchors the Chosin Chinhung-ni PPL (2044476) instead of locking wrongly on Kumya-gun;
    // when only Kumya-gun P/PPL (1878799) and ADM3 (13133952) are present, P/PPL still wins over ADM3.
    const chosinChinhung = await geo.resolveTextPlaces([
      { name: '古土里', aliases: ['고토리', 'Koto-ri'], kind: 'settlement', country: 'KP' },
      { name: '振兴里', aliases: ['진흥리'], kind: 'settlement', country: 'KP' },
    ], '', lookupKorean);
    expect(chosinChinhung.unresolved).toEqual([]);
    expect(chosinChinhung.places.map(p => p.id)).toEqual(['geonames:2043297', 'geonames:2044476']);

    const preferPplOverAdm3 = await geo.resolveTextPlaces(
      [{ name: '振兴里', aliases: ['진흥리'], kind: 'settlement', country: 'KP' }],
      '',
      async (name, cc) => (await lookupKorean(name, cc)).filter(r => r[0] === '1878799' || r[0] === '13133952'),
    );
    expect(preferPplOverAdm3.places.map(p => p.id)).toEqual(['geonames:1878799']);

    // ADM3-only Gachang-ri RR lookup expands to PPL Kachang-ni and disambiguates with an anchor in ADM1='07'.
    const hwanghaeAnchor: geo.GeoRecord = ['hw-anchor', 'Sariwon', 125.76, 38.5, 'P', 'PPLA2', '07', '', 'KP', []];
    const gachangRes = await geo.resolveTextPlaces([
      { name: '沙里院', aliases: [], kind: 'city', country: 'KP' },
      { name: '假仓里', aliases: ['Gachang-ri'], kind: 'settlement', country: 'KP' },
    ], '', async (name, cc) => cc === 'KP' && geo.normalizePlace(name) === '沙里院' ? [hwanghaeAnchor] : lookupKorean(name, cc));
    expect(gachangRes.unresolved).toEqual([]);
    expect(gachangRes.places.map(p => p.id)).toEqual(['geonames:hw-anchor', 'geonames:1876437']);

    // When only ADM3 and LCTY exist for a Korean settlement (no surviving P), ADM3 wins over duplicate LCTY.
    const onlyAdminLcty = await geo.resolveTextPlaces(
      [{ name: '新兴里', aliases: ['Sinheung-ri'], kind: 'settlement', country: 'KP' }],
      '',
      async (name, cc) => (await lookupKorean(name, cc)).filter(r => r[0] === '13573348' || r[0] === '6366517'),
    );
    expect(onlyAdminLcty.places.map(p => p.id)).toEqual(['geonames:13573348']);

    // Bugok-ri (KR L/LCTY right beside Hoeryongsa & Uijeongbu) beats distant P/PPLs and linear river-mouth bias across kinds and alias scripts.
    const uijeongbuAnchors: geo.PlaceQuery[] = [
      { name: '临津江', aliases: ['임진강', 'Imjin River'], kind: 'river', country: 'KR' },
      { name: '回龙寺', aliases: ['회룡사', 'Hoeryongsa'], kind: 'site', country: 'KR' },
      { name: '议政府', aliases: ['의정부', 'Uijeongbu'], kind: 'city', country: 'KR' },
    ];
    for (const kind of ['settlement', 'unknown'] as const) {
      for (const aliases of [['부곡리', 'Bugok-ri'], ['부곡리'], ['Bugok-ri'], ['Pugong-ni']]) {
        const res = await geo.resolveTextPlaces(
          [...uijeongbuAnchors, { name: '釜谷里', aliases, kind, country: 'KR' }],
          '',
          lookupKorean,
        );
        expect(res.unresolved, `KR/釜谷里/${kind}/${aliases.join(',')}`).toEqual([]);
        expect(res.places.find(p => p.name === '釜谷里')).toMatchObject({
          id: 'geonames:6801895', featureCode: 'LCTY', coordinates: [126.9845, 37.7279],
        });
      }
    }
    const uijeongbuOnlyRes = await geo.resolveTextPlaces(
      [uijeongbuAnchors[2]!, { name: '釜谷里', aliases: ['부곡리', 'Bugok-ri'], kind: 'settlement', country: 'KR' }],
      '',
      lookupKorean,
    );
    expect(uijeongbuOnlyRes.places.find(p => p.name === '釜谷里')?.id).toBe('geonames:6801895');
    // Negative boundaries for Bugok-ri: unanchored alone, linear river-mouth anchor alone, or same-ADM2 close competitor stay unresolved.
    expect((await geo.resolveTextPlaces([{ name: '釜谷里', aliases: ['부곡리'], kind: 'settlement', country: 'KR' }], '', lookupKorean)).unresolved).toEqual(['釜谷里']);
    expect((await geo.resolveTextPlaces([uijeongbuAnchors[0]!, { name: '釜谷里', aliases: ['부곡리'], kind: 'settlement', country: 'KR' }], '', lookupKorean)).unresolved).toEqual(['釜谷里']);
    const sameAdm2Competitor: geo.GeoRecord = ['9999901', 'Bugok-ri', 127.0, 37.9, 'L', 'LCTY', '13', '31260', 'KR', []];
    expect((await geo.resolveTextPlaces(
      [uijeongbuAnchors[2]!, { name: '釜谷里', aliases: ['부곡리'], kind: 'settlement', country: 'KR' }],
      '',
      async (name, cc) => {
        const base = await lookupKorean(name, cc);
        return cc === 'KR' && geo.normalizePlace(name) === geo.normalizePlace('부곡리') ? [...base, sameAdm2Competitor] : base;
      },
    )).unresolved).toEqual(['釜谷里']);

    // Guman-ri (Kumal-li) + Wontong-ri (Wontong): disambiguates across Hangul+MR, Hangul+RR, Hangul-only, MR-only, RR-only,
    // and mixed settlement/unknown kinds without being misled by co-located ADM4 Wontong-ri (6.53 km), distant LCTY Kumal-li (61.6 km),
    // or adjacent Haguman (12.61 km) carrying a Romanized alias.
    for (const kind of ['settlement', 'unknown'] as const) {
      for (const [gumanAliases, wontongAliases] of [
        [['구만리', 'Kuman-ni'], ['원통리', 'Wontong-ni']],
        [['구만리', 'Guman-ri'], ['원통리', 'Wontong-ri']],
        [['구만리'], ['원통리']],
        [['Kuman-ni'], ['Wontong-ni']],
        [['Guman-ri'], ['Wontong-ri']],
        [['Kuman-ni'], ['Wontong-ri']],
      ] as [string[], string[]][]) {
        const res = await geo.resolveTextPlaces([
          { name: '九万里', aliases: gumanAliases, kind, country: 'KR' },
          { name: '元通里', aliases: wontongAliases, kind, country: 'KR' },
        ], '', lookupKorean);
        expect(res.unresolved, `KR/九万里+元通里/${kind}/${gumanAliases.join('+')}/${wontongAliases.join('+')}`).toEqual([]);
        expect(res.places.find(p => p.name === '九万里')).toMatchObject({ id: 'geonames:6367685', featureCode: 'PPL' });
        expect(res.places.find(p => p.name === '元通里')).toMatchObject({ id: 'geonames:1833029', featureCode: 'PPL' });
      }
      // Hyeon-ri anchor also resolves Wontong-ri after folding its 6.53 km duplicate ADM4 centroid.
      const hyeonRes = await geo.resolveTextPlaces([
        { name: '县里', aliases: ['현리', 'Hyeon-ri'], kind, country: 'KR' },
        { name: '元通里', aliases: ['원통리', 'Wontong-ri'], kind, country: 'KR' },
      ], '', lookupKorean);
      expect(hyeonRes.unresolved, `KR/县里+元通里/${kind}`).toEqual([]);
      expect(hyeonRes.places.map(p => p.id)).toEqual(['geonames:1884030', 'geonames:1833029']);
    }
    // Explicit query for Haguman still resolves directly to Haguman (1842327), while unanchored Guman-ri/Wontong-ri and conflicting aliases stay unresolved.
    expect((await geo.resolveTextPlaces([{ name: '下九万', aliases: ['하구만', 'Haguman'], kind: 'settlement', country: 'KR' }], '', lookupKorean)).places[0]?.id).toBe('geonames:1842327');
    expect((await geo.resolveTextPlaces([{ name: '九万里', aliases: ['구만리', 'Guman-ri'], kind: 'settlement', country: 'KR' }], '', lookupKorean)).unresolved).toEqual(['九万里']);
    expect((await geo.resolveTextPlaces([{ name: '元通里', aliases: ['원통리', 'Wontong-ri'], kind: 'settlement', country: 'KR' }], '', lookupKorean)).unresolved).toEqual(['元通里']);
    expect((await geo.resolveTextPlaces([{ name: '九万里', aliases: ['구만리', 'Wontong-ri'], kind: 'settlement', country: 'KR' }], '', lookupKorean)).unresolved).toEqual(['九万里']);

    // Negative & safety boundaries:
    // 1. Single ambiguous Samso-ri alone (without Yongwon-ni, anchor, or region) must stay unresolved.
    expect((await geo.resolveTextPlaces([{ name: '三所里', aliases: ['삼소리', 'Samso-ri'], kind: 'settlement', country: 'KP' }], '', lookupKorean)).unresolved).toEqual(['三所里']);
    // Explicit station/facility mentions under kind='unknown' must not silently collapse onto the nearby town PPL.
    expect((await geo.resolveTextPlaces([{ name: '开川站', aliases: ['개천', 'Kaechon'], kind: 'unknown', country: 'KP' }], '', lookupKorean)).unresolved).toEqual(['开川站']);
    // Conflicting alias alongside Korean -si/-gun city still fails closed.
    expect((await geo.resolveTextPlaces([{ name: '价川', aliases: ['개천시', 'Hagaru-ri'], kind: 'city', country: 'KP' }], '', lookupKorean)).unresolved).toEqual(['价川']);
    // 2. Contradictory alias alongside Korean name stops resolution.
    expect((await geo.resolveTextPlaces([{ name: '龙源里', aliases: ['용원리', 'Samso-ri'], kind: 'settlement', country: 'KP' }], '', lookupKorean)).unresolved).toEqual(['龙源里']);
    // 3. Competing mutually close pairs with < 25 km margin remain unresolved.
    const competingLookup = async (n: string) => n === 'A'
      ? [['a1', 'A', 126.0, 39.5, 'P', 'PPL', '01', '', 'KP', []], ['a2', 'A', 128.0, 41.0, 'P', 'PPL', '02', '', 'KP', []]] as geo.GeoRecord[]
      : [['b1', 'B', 126.08, 39.5, 'P', 'PPL', '01', '', 'KP', []], ['b2', 'B', 128.12, 41.0, 'P', 'PPL', '02', '', 'KP', []]] as geo.GeoRecord[];
    expect((await geo.resolveTextPlaces([
      { name: 'A', aliases: [], kind: 'settlement', country: 'KP' },
      { name: 'B', aliases: [], kind: 'settlement', country: 'KP' },
    ], '', competingLookup)).unresolved).toEqual(['A', 'B']);
    // 4. Cross-country deferred pairs must not mutually disambiguate.
    const crossBorderLookup = async (n: string, cc: string) => cc === 'KP'
      ? [['k1', 'BorderA', 127.0, 38.3, 'P', 'PPL', '01', '', 'KP', []], ['k2', 'BorderA', 126.0, 40.0, 'P', 'PPL', '02', '', 'KP', []]] as geo.GeoRecord[]
      : [['r1', 'BorderB', 127.05, 38.28, 'P', 'PPL', '06', '', 'KR', []], ['r2', 'BorderB', 128.5, 35.5, 'P', 'PPL', '10', '', 'KR', []]] as geo.GeoRecord[];
    expect((await geo.resolveTextPlaces([
      { name: 'BorderA', aliases: [], kind: 'settlement', country: 'KP' },
      { name: 'BorderB', aliases: [], kind: 'settlement', country: 'KR' },
    ], '', crossBorderLookup)).unresolved).toEqual(['BorderA', 'BorderB']);
  });
});

describe('global shard IO and viewport', () => {
  it('reads only the addressed byte range, keeps alias metadata and reuses a shard', async () => {
    const key = 'FR:巴黎', shard = parseInt((await sha256Hex(key)).slice(0, 3), 16);
    const row: geo.GeoRecord = ['2988507', 'Paris', 2.35, 48.85, 'P', 'PPLC', '11', '75', 'FR', [['zh', false, '', '']]];
    const raw = strToU8(JSON.stringify({ [key]: [row] })), compressed = gzipSync(raw);
    const config: geo.GazetteerManifest = { format: 2, shards: 4096, objects: Array.from({ length: 16 }, (_, i) => ({ key: `fixture-${i}` })), ranges: [] };
    config.ranges[shard] = [7, compressed.length, raw.length];
    await env.BOOKS.put(config.objects[shard >> 8]!.key, new Uint8Array([...new Uint8Array(7), ...compressed, 0, 0]));
    const get = vi.fn((...args: Parameters<R2Bucket['get']>) => env.BOOKS.get(...args));
    const lookup = geo.gazetteerLookup({ get } as unknown as R2Bucket, config);
    expect(await lookup('巴黎', 'FR')).toEqual([row]);
    expect(await lookup('巴黎', 'FR')).toEqual([row]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]).toEqual([config.objects[shard >> 8]!.key, { range: { offset: 7, length: compressed.length } }]);
    expect(await lookup('巴黎', 'invalid')).toEqual([]);
  });
  it('fits international date-line and polar locations with valid extents', () => {
    const pacific = textMapExtent([[179, 40], [-179, 42]]);
    expect(pacific.bounds[1][0] - pacific.bounds[0][0]).toBeLessThan(3);
    expect(pacific.center[0]).toBe(-180);
    for (const lat of [-90, 90]) {
      const result = textMapExtent([[0, lat]]);
      expect(result.bounds[1][1]).toBeGreaterThan(result.bounds[0][1]);
      expect(Math.abs(result.center[1])).toBeLessThanOrEqual(85);
    }
  });
});

describe('latitude and longitude graticule lines', () => {
  it('deterministically resolves canonical parallels, meridians, and explicit DMS/decimal coordinates while rejecting non-graticule boundaries', () => {
    expect(parseGeoLine('三八线')).toMatchObject({ id: 'geoline:lat:38', axis: 'lat', degree: 38, modernName: '38°N', anchorCountries: ['KP', 'KR'] });
    expect(parseGeoLine('三八線', ['38th parallel north'])).toMatchObject({ id: 'geoline:lat:38', axis: 'lat', degree: 38 });
    expect(parseGeoLine('一七线')).toMatchObject({ id: 'geoline:lat:17', axis: 'lat', degree: 17, anchorCountries: ['VN'] });
    expect(parseGeoLine('赤道', ['Equator'])).toMatchObject({ id: 'geoline:lat:0', axis: 'lat', degree: 0, modernName: '0°' });
    expect(parseGeoLine('北回归线', ['Tropic of Cancer'])).toMatchObject({ id: 'geoline:lat:23.436', axis: 'lat', degree: 23.436, modernName: '23.436°N' });
    expect(parseGeoLine('南极圈', ['Antarctic Circle'])).toMatchObject({ id: 'geoline:lat:-66.564', axis: 'lat', degree: -66.564, modernName: '66.564°S' });
    expect(parseGeoLine('本初子午线', ['Prime Meridian'])).toMatchObject({ id: 'geoline:lon:0', axis: 'lon', degree: 0, modernName: '0°' });
    expect(parseGeoLine('180度经线')).toMatchObject({ id: 'geoline:lon:180', axis: 'lon', degree: 180, modernName: '180°' });
    expect(parseGeoLine('北纬38度线')).toMatchObject({ id: 'geoline:lat:38', axis: 'lat', degree: 38 });
    expect(parseGeoLine('北纬三十八度')).toMatchObject({ id: 'geoline:lat:38', axis: 'lat', degree: 38 });
    expect(parseGeoLine('北纬38°15′')).toMatchObject({ id: 'geoline:lat:38.25', axis: 'lat', degree: 38.25, modernName: '38.25°N' });
    expect(parseGeoLine('南纬23.5°')).toMatchObject({ id: 'geoline:lat:-23.5', axis: 'lat', degree: -23.5, modernName: '23.5°S' });
    expect(parseGeoLine('东经120度')).toMatchObject({ id: 'geoline:lon:120', axis: 'lon', degree: 120, modernName: '120°E' });
    expect(parseGeoLine('西经75°')).toMatchObject({ id: 'geoline:lon:-75', axis: 'lon', degree: -75, modernName: '75°W' });
    expect(parseGeoLine('120th meridian west')).toMatchObject({ id: 'geoline:lon:-120', axis: 'lon', degree: -120, modernName: '120°W' });

    // Non-graticule frontlines, ambiguous/unitless numbers, out-of-range coordinates, and conflicting aliases must stay rejected.
    expect(parseGeoLine('堪萨斯线')).toBeNull();
    expect(parseGeoLine('怀俄明线')).toBeNull();
    expect(parseGeoLine('马奇诺防线')).toBeNull();
    expect(parseGeoLine('胡焕庸线')).toBeNull();
    expect(parseGeoLine('38°')).toBeNull();
    expect(parseGeoLine('38°C')).toBeNull();
    expect(parseGeoLine('北纬90°')).toBeNull();
    expect(parseGeoLine('东经181°')).toBeNull();
    expect(parseGeoLine('北纬38°', ['38°S'])).toBeNull();
    expect(textMayContainGeoLine('而后沿着三八线南侧连接永平')).toBe(true);
    expect(textMayContainGeoLine('从堪萨斯线向北推进')).toBe(false);
  });

  it('allows global geo_line queries with empty country in LLM parsing while still rejecting vague countryless places', () => {
    const parsed = parseTextPlacesResponse(JSON.stringify({
      title: '三八线攻防',
      period: '',
      region: '',
      places: [
        { name: '三八线', aliases: ['38th Parallel North'], kind: 'parallel', country: '' },
        { name: '赤道', aliases: ['Equator'], kind: 'unknown', country: '' },
        { name: '太平洋', aliases: [], kind: 'ocean', country: '' },
      ],
    }));
    expect(parsed.places).toEqual([
      { name: '三八线', aliases: ['38th Parallel North'], kind: 'geo_line', country: '' },
      { name: '赤道', aliases: ['Equator'], kind: 'geo_line', country: '' },
    ]);
  });

  it('resolves 三八线 alongside Korean settlements, anchors extent locally, deletes geoline IDs, and refreshes pre-v18 caches missing a parallel', async () => {
    const { request, user, book, client } = await setup();
    const koreanTowns: Record<string, geo.GeoRecord[]> = {
      'KR:永平': [['1833290', 'Yongp’yŏng', 127.2036, 38.0119, 'P', 'PPL', '13', '', 'KR', []]],
      'KR:华川': [['1843841', 'Hwacheon', 127.7086, 38.1061, 'P', 'PPLA2', '06', '', 'KR', []]],
      'KR:杨口': [['1832957', 'Yanggu', 127.9894, 38.1058, 'P', 'PPLA2', '06', '', 'KR', []]],
    };
    vi.mocked(geo.gazetteerLookup).mockReturnValue(async (name, country) => koreanTowns[`${country}:${name}`] ?? []);

    const passage = '“堪萨斯线”是“撕裂作战”没有达成的一条战线目标，即从涟川而后沿着三八线南侧连接永平、华川、杨口所构成的一条防御线。';
    const digest = await sha256Hex(`v2-global:${manifest.sha256}:${passage}`);
    const key = `${atlasPrefix(user.id, book.id)}text/${digest}.json`;

    // Pre-v18 complete cache without the 38th parallel must become eligible for refresh once confirmed.
    const oldResult: TextAtlasResult = {
      cacheId: `text-${digest}`, status: 'ready', cached: false, unresolved: [], createdAt: 1,
      map: {
        id: `text-${digest}`, title: '防御线', period: '', number: '',
        bounds: [[127, 37.9], [128.2, 38.2]], center: [127.6, 38.05],
        places: [{ id: 'geonames:1833290', name: '永平', modernName: 'Yongp’yŏng', coordinates: [127.2036, 38.0119], imagePoint: null, source: 'GeoNames', sourceUrl: 'https://www.geonames.org/1833290/', featureCode: 'PPL', countryCode: 'KR' }],
      },
    };
    await env.BOOKS.put(key, JSON.stringify({ status: 'ready', startedAt: 1, resolverVersion: 17, result: oldResult }));
    expect(geo.reusableTextResult(oldResult, 17, passage)).toBe(false);
    expect(geo.reusableTextResult(oldResult, 17, '没有任何经纬线提及的普通段落')).toBe(true);

    restore = mockFetch({
      'https://llm.test/chat/completions': () => Response.json({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              title: '三八线防御线',
              period: '',
              region: '',
              places: [
                { name: '三八线', aliases: ['38th Parallel North'], kind: 'geo_line', country: '' },
                { name: '永平', aliases: [], kind: 'settlement', country: 'KR' },
                { name: '华川', aliases: [], kind: 'city', country: 'KR' },
                { name: '杨口', aliases: [], kind: 'city', country: 'KR' },
              ],
            }),
          },
        }],
        usage: { prompt_tokens: 180, completion_tokens: 90 },
      }),
    }).restore;

    const refreshed = await (await request({ text: passage, confirmed: true })).json<TextAtlasResult>();
    expect(refreshed.status).toBe('ready');
    expect(refreshed.cached).toBe(false);
    expect(refreshed.map?.places.map(p => p.id)).toEqual([
      'geoline:lat:38', 'geonames:1833290', 'geonames:1843841', 'geonames:1832957',
    ]);
    const parallel = refreshed.map!.places.find(p => p.id === 'geoline:lat:38')!;
    expect(parallel.source).toBe('Geographic Grid');
    expect(parallel.sourceUrl).toBeUndefined();
    expect(parallel.line?.axis).toBe('lat');
    expect(parallel.line?.degree).toBe(38);
    expect(parallel.line?.focusSpan?.[0]).toBeLessThan(127);
    expect(parallel.line?.focusSpan?.[1]).toBeGreaterThan(128);
    // Bounds remain tightly centered around central Korea rather than stretching globally.
    expect(refreshed.map!.bounds[1][0] - refreshed.map!.bounds[0][0]).toBeLessThan(2);

    // Invalid geoline ID rejected with 400; valid geoline ID deletes cleanly.
    expect((await client.fetch(`/api/books/${book.id}/text-atlas/places/geoline%3Alat%3Abad`, { method: 'DELETE', json: { confirmed: true } })).status).toBe(400);
    expect((await client.fetch(`/api/books/${book.id}/text-atlas/places/geoline%3Alat%3A38`, { method: 'DELETE', json: { confirmed: true } })).status).toBe(200);
    const afterDelete = await (await request({ text: passage, confirmed: true })).json<TextAtlasResult>();
    expect(afterDelete.cached).toBe(true);
    expect(afterDelete.map?.places.some(p => p.id === 'geoline:lat:38')).toBe(false);
    expect(afterDelete.map?.places.some(p => p.id === 'geonames:1833290')).toBe(true);
  });
});
