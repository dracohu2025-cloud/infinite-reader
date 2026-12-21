import { z } from 'zod';
import type { PodcastSpeaker } from '../../../shared/podcast';
import type { ChapterSlide } from '../../../shared/slides';
import { startAiCall, type AiUsageContext } from '../lib/aiUsage';
import { HttpError } from '../lib/util';

export interface ScriptTurn {
  speaker: PodcastSpeaker;
  speakerName: string;
  voice: string;
  text: string;
  slideIndex: number;
}

export interface PodcastScript {
  title: string;
  language: 'zh' | 'en';
  turns: ScriptTurn[];
}

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

export const PODCAST_CAST = {
  zh: {
    host: { speaker: 'host' as const, speakerName: '咪仔', voice: 'mizai_zh', speed: 1.03 },
    guest: { speaker: 'guest' as const, speakerName: '大一', voice: 'da_yi_zh', speed: 0.98 },
  },
  en: {
    host: { speaker: 'host' as const, speakerName: 'Kayla', voice: 'kayla_en', speed: 1.02 },
    guest: { speaker: 'guest' as const, speakerName: 'Owen', voice: 'owen_en', speed: 0.98 },
  },
} as const;

export function detectPodcastLanguage(title: string, slides: ChapterSlide[]): 'zh' | 'en' {
  const sample = `${title} ${slides.map((s) => `${s.title} ${s.takeaway}`).join(' ')}`;
  return CJK_RE.test(sample) ? 'zh' : 'en';
}

const rawScriptSchema = z.object({
  turns: z
    .array(
      z.object({
        speaker: z.enum(['host', 'guest']),
        text: z.string().trim().min(2).max(500),
        slideIndex: z.number().int().min(0),
      }).strict(),
    )
    .min(4)
    .max(20),
}).strict();

export function parsePodcastScript(content: string, title: string, language: 'zh' | 'en', slideCount: number): PodcastScript {
  let parsed: z.infer<typeof rawScriptSchema>;
  try {
    parsed = rawScriptSchema.parse(JSON.parse(content));
  } catch {
    throw new HttpError(502, 'podcast_script_invalid', 'The generated podcast script could not be validated.');
  }
  const cast = PODCAST_CAST[language];
  let lastIndex = 0;
  const turns: ScriptTurn[] = parsed.turns.map((turn) => {
    const bounded = Math.min(Math.max(0, turn.slideIndex), Math.max(0, slideCount - 1));
    // Ensure slide progress stays smoothly forward so the deck never whipsaws backward mid-episode.
    const slideIndex = Math.max(lastIndex, bounded);
    lastIndex = slideIndex;
    const actor = cast[turn.speaker];
    return {
      speaker: actor.speaker,
      speakerName: actor.speakerName,
      voice: actor.voice,
      text: turn.text.replace(/\s+/g, ' ').trim(),
      slideIndex,
    };
  });
  return { title, language, turns };
}

export async function generatePodcastScript(
  env: Env,
  input: { title: string; slides: ChapterSlide[]; excerpt?: string },
  context: AiUsageContext,
  preserve: (raw: string) => Promise<void>,
): Promise<PodcastScript> {
  const language = detectPodcastLanguage(input.title, input.slides);
  const slideCount = input.slides.length;
  const cast = PODCAST_CAST[language];
  const payload = {
    title: input.title,
    slides: input.slides.map((s, index) => ({ index, title: s.title, takeaway: s.takeaway, items: s.items })),
    ...(input.excerpt ? { excerpt: input.excerpt.slice(0, 2800) } : {}),
  };
  const systemPrompt = language === 'zh'
    ? `你是一档爆款中文读书播客的脚本编剧。请根据提供的章节幻灯片（索引 0 到 ${slideCount - 1}），写一段约 3 分钟的双人对谈脚本，让读者能边听边看自动翻页的 PPT。
角色设定：
- host（${cast.host.speakerName}）：好奇、幽默、嘴替型主持人，擅长抛问题、打比方、轻松接话。
- guest（${cast.guest.speakerName}）：温和、通透的书友嘉宾，擅长用大白话讲清作者的核心观点和最有意思的细节。
严格要求：
1. 整体风格轻松、通俗易懂、口语化，像两个爱读书的朋友喝着咖啡聊天；绝对不要念稿、不要堆砌晦涩术语、不要生硬报“第几页PPT”。
2. 对话共 10–14 轮，总字数严格控制在 680–820 个汉字之间（刚好约 3 分钟自然语速），两位角色自然交替发言，每轮 1–3 句短话，适度使用“哇”、“对对对”、“说白了”、“你看”等自然口语过渡。
3. 每轮必须带 "slideIndex"（整数 0..${slideCount - 1}），表示说这句时屏幕上应展示哪张幻灯片；slideIndex 必须从 0 开始按顺序递增、覆盖每一张幻灯片，确保听众听到对应内容时刚好翻页。
4. 只使用提供的材料，不要编造书外事实或虚构数字；不要输出方括号舞台提示、Markdown 或 HTML，直接写自然可朗读的台词。
5. 只输出严格 JSON：{"turns":[{"speaker":"host|guest","slideIndex":0,"text":"..."}]}。`
    : `You are writing a breezy, engaging 3-minute two-host book podcast script aligned to a chapter's slide deck (indices 0 to ${slideCount - 1}).
Hosts:
- host (${cast.host.speakerName}): curious, warm, witty, asks relatable questions and reacts naturally.
- guest (${cast.guest.speakerName}): clear, calm, insightful, explains ideas with plain language and vivid everyday analogies.
Rules:
1. Keep the tone light, conversational, and accessible—like two smart friends chatting over coffee. Never read slides verbatim, avoid jargon dumps, and never say "slide number X".
2. Write 10–14 turns totaling ~390–470 English words (~3 minutes spoken). Alternate speakers naturally; keep each turn concise (1–3 sentences).
3. Every turn must include "slideIndex" (integer 0..${slideCount - 1}). Progress monotonically from 0 through ${slideCount - 1} so every slide is covered in order.
4. Stay strictly faithful to the provided material. No stage directions, brackets, Markdown, or HTML—only clean spoken text.
5. Return strict JSON only: {"turns":[{"speaker":"host|guest","slideIndex":0,"text":"..."}]}.`;

  const userJson = JSON.stringify(payload);
  const call = await startAiCall(env, {
    ...context,
    feature: 'chapter_podcast',
    provider: 'deepseek',
    model: 'deepseek-flash',
    inputCharacters: userJson.length,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  let failure: string | undefined;
  try {
    const response = await fetch(`${env.DEEPSEEK_BASE_URL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: 'deepseek-flash',
        stream: false,
        thinking: { type: 'disabled' },
        max_tokens: 4000,
        temperature: 0.7,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userJson },
        ],
      }),
    });
    call.http(response.status);
    const body = (await response.json()) as { choices?: { finish_reason?: string; message?: { content?: string } }[] };
    call.observe(body);
    if (!response.ok) throw new HttpError(502, 'podcast_script_provider', 'Podcast script service is temporarily unavailable.');
    const choice = body.choices?.[0];
    if (choice?.finish_reason !== 'stop' || !choice.message?.content) {
      throw new HttpError(502, 'podcast_script_incomplete', 'Podcast script did not finish.');
    }
    const content = choice.message.content;
    if (content.length > 50_000) throw new HttpError(502, 'podcast_script_invalid', 'Podcast script exceeded limit.');
    await preserve(content);
    return parsePodcastScript(content, input.title, language, slideCount);
  } catch (err) {
    failure = controller.signal.aborted ? 'podcast_script_timeout' : err instanceof HttpError ? err.code : 'podcast_script_unavailable';
    throw new HttpError(502, failure, 'Podcast script generation failed.');
  } finally {
    clearTimeout(timer);
    await call.finish({ status: failure ? 'failed' : 'succeeded', errorCode: failure });
  }
}

const falTtsResponseSchema = z.object({
  audio: z.object({ url: z.string().url() }),
});

function isAllowedFalAudioUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'fal.media' || h.endsWith('.fal.media') || h === 'fal.ai' || h.endsWith('.fal.ai');
  } catch {
    return false;
  }
}

export async function synthesizePodcastTurn(
  env: Env & { FAL_KEY?: string },
  turn: ScriptTurn,
  language: 'zh' | 'en',
  context: AiUsageContext,
): Promise<Uint8Array> {
  if (!env.FAL_KEY) throw new HttpError(503, 'podcast_unavailable', 'Voice synthesis service unavailable.');
  const speed = PODCAST_CAST[language][turn.speaker].speed;
  const inputChars = [...turn.text].length;
  const call = await startAiCall(env, {
    ...context,
    feature: 'chapter_podcast',
    provider: 'fal',
    model: 'bytedance/seed-tts/v3',
    inputCharacters: inputChars,
  });
  let failure: string | undefined;
  try {
    const res = await fetch('https://fal.run/bytedance/seed-tts/v3', {
      method: 'POST',
      headers: {
        Authorization: `Key ${env.FAL_KEY}`,
        'Content-Type': 'application/json',
        'X-Fal-Tags': `feature=chapter_podcast,book=${context.bookId ?? 'unknown'}`,
      },
      body: JSON.stringify({
        text: turn.text,
        voice: turn.voice,
        output_format: 'mp3',
        sample_rate: 24000,
        speed,
        volume: 1.0,
        pitch: 0,
      }),
      signal: AbortSignal.timeout(60_000),
      redirect: 'manual',
    });
    call.http(res.status);
    const requestId = res.headers.get('x-fal-request-id') ?? res.headers.get('x-request-id');
    if (requestId) call.observe({ id: requestId });
    const unitsHeader = res.headers.get('x-fal-billable-units');
    if (unitsHeader !== null) {
      const parsedUnits = Number(unitsHeader);
      if (Number.isFinite(parsedUnits) && parsedUnits >= 0) {
        call.observe({ usage: { fal_billable_units: parsedUnits } });
      }
    }
    if (!res.ok) {
      throw new HttpError(res.status === 429 ? 429 : 502, `podcast_tts_http_${res.status}`, 'Voice synthesis failed.');
    }
    const body = falTtsResponseSchema.parse(await res.json());
    if (!isAllowedFalAudioUrl(body.audio.url)) {
      throw new HttpError(502, 'podcast_audio_url_invalid', 'Unexpected audio URL from voice provider.');
    }
    const audioRes = await fetch(body.audio.url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' });
    if (!audioRes.ok) throw new HttpError(502, 'podcast_audio_download', 'Could not download synthesized audio.');
    const bytes = new Uint8Array(await audioRes.arrayBuffer());
    if (bytes.byteLength < 64) throw new HttpError(502, 'podcast_audio_empty', 'Synthesized audio was empty.');
    return bytes;
  } catch (err) {
    failure = err instanceof HttpError ? err.code : 'podcast_tts_unavailable';
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, failure, 'Voice synthesis failed.');
  } finally {
    await call.finish({ status: failure ? 'failed' : 'succeeded', errorCode: failure });
  }
}
