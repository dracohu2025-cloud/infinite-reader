import { key as slidesKey, type SlidesJob } from '../slides/jobs';

const FULL_CHAPTER_MAX_CHARS = 40_000;

/**
 * Detect whether a paragraph looks like an endnote/bibliography citation line
 * (e.g. "Leslie Le Fan account in LaForte and Marcello, eds., Remembering Pearl Harbor, p. 162.").
 */
function isCitationLikeLine(line: string): boolean {
  const s = line.trim();
  if (!s) return false;
  if (/^\[\s*[←↩]?\s*\d+\]/.test(s)) return true;
  if (/^(?:注|注释|参考(?:书目|文献)|引文来源|Notes|Bibliography|Sources|References)\s*[:：]?$/i.test(s)) return true;
  let score = 0;
  if (/\b(?:quoted in|account in|interview in|cited in|letter to|diary entry|memorandum|eds?\.,?|pp?\.\s*\d+|vol\.\s*\d+|ibid\.?)\b/i.test(s)) score += 2;
  if (/\bp\.\s*\d+\b/i.test(s)) score += 1;
  if (/《[^》]{2,60}》/.test(s) && /第\s*\d+\s*页|p\.\s*\d+|出版|编/.test(s)) score += 2;
  if (/[（(][^）)]{0,20}\d{4}[^）)]{0,20}[）)]/.test(s) && /\.\s*$/.test(s) && s.length < 240) score += 1;
  if (/^(?:\d{1,3}[.、]\s*)?[A-Z][A-Za-z.\-'\s]{2,40},\s*(?:[A-Z]|The\b|A\b|An\b)/.test(s) && /\d{4}|p\.\s*\d+/.test(s)) score += 1;
  return score >= 2;
}

/**
 * Trim dense trailing endnote / bibliography blocks from a chapter so podcasts spend
 * their time on real narrative prose rather than reading source citations aloud.
 */
export function stripReferenceTail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length < 800) return trimmed;
  // Normalize double spaces often produced by Calibre EPUB footnote flattening.
  const lines = trimmed.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 6) {
    // Handle single-line flattened endnote tails (e.g. "... p. 112.  Leslie Le Fan account in ... p. 162.").
    const flatTail = splitFlatCitationTail(trimmed);
    return flatTail;
  }

  let cut = lines.length;
  let citationRun = 0;
  let proseRun = 0;
  // Walk backward from the end to find where a dense citation block begins.
  for (let i = lines.length - 1; i >= Math.floor(lines.length * 0.4); i--) {
    if (isCitationLikeLine(lines[i]!)) {
      citationRun++;
      proseRun = 0;
      if (citationRun >= 3) cut = i;
    } else {
      proseRun++;
      if (proseRun >= 2) break;
    }
  }
  const result = lines.slice(0, cut).join('\n\n').trim();
  return result.length >= 400 ? splitFlatCitationTail(result) : splitFlatCitationTail(trimmed);
}

function splitFlatCitationTail(text: string): string {
  // Look only in the final 45% of text for clusters of English endnote markers.
  const searchFrom = Math.floor(text.length * 0.55);
  const tail = text.slice(searchFrom);
  const markerRe = /\b(?:account in|quoted in|interview in|ibid\.|eds?\.,|\bpp?\.\s*\d+)\b/gi;
  const matches = [...tail.matchAll(markerRe)];
  if (matches.length < 4) return text;
  // Find the first sentence boundary before the dense cluster (at least 4 hits in 1200 chars).
  for (let i = 0; i <= matches.length - 4; i++) {
    const first = matches[i]!.index ?? 0;
    const fourth = matches[i + 3]!.index ?? 0;
    if (fourth - first <= 1400) {
      const absStart = searchFrom + first;
      // Walk back to a sentence or newline boundary, capped at 260 chars before marker.
      const windowStart = Math.max(Math.floor(text.length * 0.4), absStart - 260);
      const back = text.slice(windowStart, absStart);
      const breakRel = Math.max(back.lastIndexOf('\n'), back.lastIndexOf('。'), back.lastIndexOf('！'), back.lastIndexOf('？'));
      const cutAt = breakRel >= 0 ? windowStart + breakRel + 1 : absStart;
      const kept = text.slice(0, cutAt).trim();
      return kept.length >= 400 ? kept : text;
    }
  }
  return text;
}

export interface PodcastChapterMaterial {
  title: string;
  mode: 'full' | 'summaries';
  text: string;
}

function isNotesOnlySummary(summary: string): boolean {
  return /本(?:章|节)?(?:这一)?部分.{0,12}(?:注释|出处|参考文献|尾注)/.test(summary.slice(0, 120))
    || /notes and citations|bibliography only/i.test(summary.slice(0, 120));
}

/**
 * Load the FULL chapter material for Podcast V2:
 * - <= 40,000 chars (after stripping trailing references): pass the ENTIRE chapter prose!
 * - > 40,000 chars: pass ALL non-notes section summaries + opening/middle/closing excerpts.
 */
export async function loadChapterMaterialForPodcast(
  env: Env,
  sJob: SlidesJob,
  fallbackTitle: string,
): Promise<PodcastChapterMaterial> {
  const srcObj = await env.BOOKS.get(slidesKey(sJob, 'source'));
  if (!srcObj) {
    return { title: fallbackTitle, mode: 'summaries', text: '' };
  }
  const src = await srcObj.json<{ title?: string; parts?: string[] }>();
  const title = src.title || fallbackTitle;
  const parts = src.parts ?? [];
  const joined = parts.join('\n\n').trim();
  const cleaned = stripReferenceTail(joined);

  if (cleaned.length > 0 && cleaned.length <= FULL_CHAPTER_MAX_CHARS) {
    return { title, mode: 'full', text: cleaned };
  }

  // Long chapter (>40k chars): collect ALL saved section summaries + raw opening/middle/closing slices.
  const summaries: string[] = [];
  if (sJob.total_parts > 1) {
    const summaryCount = sJob.total_parts - 1;
    for (let i = 0; i < summaryCount; i++) {
      const rawObj = await env.BOOKS.get(slidesKey(sJob, `raw/${i}`));
      if (!rawObj) continue;
      try {
        const rawStr = await rawObj.json<string>();
        const parsed = JSON.parse(rawStr) as { summary?: string };
        const text = parsed.summary?.trim();
        if (text && !isNotesOnlySummary(text)) {
          summaries.push(`【第 ${i + 1} 段摘要】\n${text}`);
        }
      } catch { /* skip unreadable summary */ }
    }
  }

  const opening = cleaned.slice(0, 2200);
  const midStart = Math.max(0, Math.floor(cleaned.length / 2) - 900);
  const middle = cleaned.length > 8000 ? cleaned.slice(midStart, midStart + 1800) : '';
  const closing = cleaned.length > 5000 ? cleaned.slice(-2200) : '';

  const blocks = [
    ...summaries,
    opening ? `【原文开篇节选】\n${opening}` : '',
    middle ? `【原文中段节选】\n${middle}` : '',
    closing ? `【原文结尾节选】\n${closing}` : '',
  ].filter(Boolean);

  return {
    title,
    mode: 'summaries',
    text: blocks.join('\n\n').slice(0, FULL_CHAPTER_MAX_CHARS),
  };
}
