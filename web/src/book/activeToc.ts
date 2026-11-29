import type { Page } from './layout'
import type { Chapter, TocItem } from './types'

export type VisibleTocPage = Pick<Page, 'chapter' | 'start' | 'end' | 'chapterStart' | 'blank' | 'special'>

function isContentPage(page: VisibleTocPage | undefined): page is VisibleTocPage {
  return !!page && !page.special && !page.blank
}

function tocOffset(item: TocItem, chapters: readonly Chapter[]): number {
  if (item.block === undefined) return 0
  return chapters[item.chapter]?.blocks[item.block]?.start ?? 0
}

/**
 * Determine which TOC entry corresponds to the currently visible reading spread.
 *
 * Returns `-1` when the book has no TOC or only cover/title/blank pages are visible.
 * On a two-page desktop spread where the right page starts a new chapter while the
 * left page only finishes the previous chapter, the newly started chapter wins so
 * jumping to a chapter via the TOC and reopening it highlights that exact chapter.
 */
export function activeTocIndex(
  toc: readonly TocItem[],
  chapters: readonly Chapter[],
  visiblePages: readonly (VisibleTocPage | undefined)[],
): number {
  if (!toc.length) return -1
  const content = visiblePages.filter(isContentPage)
  if (!content.length) return -1

  let activePage = content[0]
  if (content.length > 1) {
    const [left, right] = content
    if (right.chapter !== left.chapter && right.chapterStart && !left.chapterStart) {
      activePage = right
    }
  }

  const activeChapter = activePage.chapter
  const spreadEnd = content
    .filter((page) => page.chapter === activeChapter)
    .reduce((max, page) => Math.max(max, page.end > page.start ? page.end - 1 : page.start), activePage.start)

  let best = -1
  for (let i = 0; i < toc.length; i++) {
    const item = toc[i]
    const offset = tocOffset(item, chapters)
    if (item.chapter < activeChapter || (item.chapter === activeChapter && offset <= spreadEnd)) {
      best = i
    }
  }
  return best
}
