import type { Block, TextRun } from './types'

const CJK_EDGE_RE = /[\u2e80-\u312f\u3190-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u{20000}-\u{3134f}，。、；：！？（）「」『』《》〈〉【】〔〕］｝“”‘’…—·]/u

function lastCharOf(text: string): string {
  const chars = Array.from(text)
  return chars.at(-1) ?? ''
}

function nextTextFirstChar(group: readonly Block[], from: number): string {
  for (let i = from; i < group.length; i++) {
    const b = group[i]
    if (b.kind === 'img') continue
    const ch = Array.from(b.text)[0]
    if (ch) return ch
  }
  return ''
}

function isInlineGroupImage(
  b: Block,
  groupHasText: boolean,
  imageSizes?: ReadonlyMap<string, { w: number; h: number }>,
): boolean {
  const img = b.img
  if (!img || img.footnote || img.block || !groupHasText) return false
  if (img.inline) return true
  if (img.isolated || !imageSizes) return false
  const sz = imageSizes.get(img.path)
  if (!sz || sz.w <= 0 || sz.h <= 0) return false
  return sz.w <= 220 && sz.h <= 200
}

/** Layout-only reconstruction. Keep the parsed blocks/text and all stored offsets intact. */
export function inlineImageFootnotes(
  blocks: Block[],
  imageSizes?: ReadonlyMap<string, { w: number; h: number }>,
): Block[] {
  const flowsWithText = new Set<number>()
  for (const b of blocks) {
    if (b.flowId !== undefined && b.kind !== 'img' && b.kind !== 'hr' && b.text.trim().length > 0) {
      flowsWithText.add(b.flowId)
    }
  }
  const canInlineBlock = (b: Block) => {
    if (b.kind === 'hr') return false
    if (b.kind !== 'img') return true
    if (b.img?.footnote) return true
    return b.flowId !== undefined && isInlineGroupImage(b, flowsWithText.has(b.flowId), imageSizes)
  }

  const result: Block[] = []
  for (let i = 0; i < blocks.length;) {
    const first = blocks[i]
    let end = i + 1
    if (first.flowId !== undefined && canInlineBlock(first)) {
      while (
        end < blocks.length &&
        blocks[end].flowId === first.flowId &&
        blocks[end].footnoteDefinition === first.footnoteDefinition &&
        canInlineBlock(blocks[end])
      ) {
        end++
      }
    }
    const group = blocks.slice(i, end)
    const hasInlineImg = group.some(b => b.kind === 'img' && canInlineBlock(b))
    if (!hasInlineImg) {
      result.push(...group)
    } else if (!group.some(b => b.kind === 'img' && !b.img?.footnote)) {
      const base = group.find(b => b.kind !== 'img') ?? { ...first, kind: 'p' as const, align: undefined }
      const runs: TextRun[] = []
      let text = ''
      for (const block of group) {
        // Original block separators still consume exactly their original offsets.
        const gap = ' '.repeat(Math.max(0, block.start - first.start - text.length))
        if (gap) { runs.push({ text: gap }); text += gap }
        if (block.img?.footnote) {
          // An image has no source text. Its badge must not insert a character into
          // saved anchors, even at the very end of a chapter.
          runs.push({ text: '', footnote: block.img.footnote })
        } else { runs.push(...block.runs); text += block.text }
      }
      const literary = base.literary ? { ...base.literary, first: first.literary?.first, last: group.at(-1)?.literary?.last } : undefined
      result.push({ ...base, literary, start: first.start, text, runs, img: undefined, ids: group.flatMap(b => b.ids ?? []) })
    } else {
      const base = group.find(b => b.kind !== 'img') ?? { ...first, kind: 'p' as const, align: undefined }
      const runs: TextRun[] = []
      let text = ''
      let cursor = first.start
      for (let gi = 0; gi < group.length; gi++) {
        const block = group[gi]
        const nextBlock = group[gi + 1]
        if (block.kind !== 'img') {
          if (block.start > cursor) {
            runs.push({ text: '', offsetSpan: block.start - cursor })
            cursor = block.start
          }
          runs.push(...block.runs)
          text += block.text
          cursor += block.text.length
          continue
        }
        const targetNext = nextBlock ? nextBlock.start : block.start
        if (block.img?.footnote) {
          const preGap = Math.max(0, block.start - cursor)
          if (preGap > 0) {
            runs.push({ text: '', offsetSpan: preGap })
            cursor += preGap
          }
          const span = Math.max(0, targetNext - cursor)
          runs.push({ text: '', footnote: block.img.footnote, offsetSpan: span })
          cursor += span
        } else if (block.img) {
          const prevCh = lastCharOf(text)
          const nextCh = nextTextFirstChar(group, gi + 1)
          const span = Math.max(0, targetNext - cursor)
          runs.push({
            text: '',
            offsetSpan: span,
            inlineImage: {
              path: block.img.path,
              alt: block.img.alt,
              widthEm: block.img.widthEm,
              heightEm: block.img.heightEm,
              valign: block.img.valign,
              inlineQuote: block.img.inlineQuote,
              spaceBefore: Boolean(block.img.spaceBefore && prevCh && !CJK_EDGE_RE.test(prevCh)),
              spaceAfter: Boolean(block.img.spaceAfter && nextCh && !CJK_EDGE_RE.test(nextCh)),
            },
          })
          cursor += span
        }
      }
      const literary = base.literary ? { ...base.literary, first: first.literary?.first, last: group.at(-1)?.literary?.last } : undefined
      result.push({ ...base, literary, start: first.start, text, runs, img: undefined, ids: group.flatMap(b => b.ids ?? []) })
    }
    i = end
  }
  return result
}
