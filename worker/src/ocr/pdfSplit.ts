import { PDFDocument } from 'pdf-lib';
import type { ReadingDirection } from '../../../shared/pdfProfile';

export interface SplitPageEntry {
  pdfPage: number;
  subIndex?: number;
  /** Visual normalized [x0, y0, x1, y1] slice on the original physical page when 2-up spread split is active. */
  sourceCrop?: [number, number, number, number];
}

export interface BuiltBatchPdf {
  bytes: Uint8Array;
  pageMap: SplitPageEntry[];
}

/**
 * Extract only the requested 1-based physical pages into a compact batch PDF.
 * When `splitSpread` is enabled, wide 2-up spread pages (visual w/h >= 1.18) are duplicated
 * and cropped down the center gutter into two single-page halves in LTR or RTL reading order.
 */
export async function buildOcrBatchPdf(
  pdfBytes: Uint8Array,
  pages: readonly number[],
  opts: { splitSpread: boolean; readingDirection: ReadingDirection },
): Promise<BuiltBatchPdf> {
  const src = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  const totalPages = src.getPageCount();
  const out = await PDFDocument.create();
  const pageMap: SplitPageEntry[] = [];

  for (const pdfPage of pages) {
    if (pdfPage < 1 || pdfPage > totalPages) continue;
    const srcIdx = pdfPage - 1;
    const srcPage = src.getPage(srcIdx);
    const box = srcPage.getCropBox() ?? srcPage.getMediaBox();
    const rot = ((srcPage.getRotation().angle % 360) + 360) % 360;
    const visualW = rot === 90 || rot === 270 ? box.height : box.width;
    const visualH = rot === 90 || rot === 270 ? box.width : box.height;
    const isWideSpread = opts.splitSpread && visualH > 0 && visualW / visualH >= 1.18;

    if (!isWideSpread) {
      const [copied] = await out.copyPages(src, [srcIdx]);
      if (copied) {
        out.addPage(copied);
        pageMap.push({ pdfPage });
      }
      continue;
    }

    // Compute raw PDF coordinate boxes for visual left and visual right halves.
    let leftBox: { x: number; y: number; width: number; height: number };
    let rightBox: { x: number; y: number; width: number; height: number };
    if (rot === 90) {
      const half = box.height / 2;
      // 90° clockwise: top (high y) becomes visual right, bottom (low y) becomes visual left.
      leftBox = { x: box.x, y: box.y, width: box.width, height: half };
      rightBox = { x: box.x, y: box.y + half, width: box.width, height: half };
    } else if (rot === 270) {
      const half = box.height / 2;
      // 270° clockwise: high y becomes visual left, low y becomes visual right.
      leftBox = { x: box.x, y: box.y + half, width: box.width, height: half };
      rightBox = { x: box.x, y: box.y, width: box.width, height: half };
    } else if (rot === 180) {
      const half = box.width / 2;
      leftBox = { x: box.x + half, y: box.y, width: half, height: box.height };
      rightBox = { x: box.x, y: box.y, width: half, height: box.height };
    } else {
      const half = box.width / 2;
      leftBox = { x: box.x, y: box.y, width: half, height: box.height };
      rightBox = { x: box.x + half, y: box.y, width: half, height: box.height };
    }

    const halves: { box: { x: number; y: number; width: number; height: number }; crop: [number, number, number, number] }[] =
      opts.readingDirection === 'rtl'
        ? [
            { box: rightBox, crop: [0.5, 0, 1, 1] },
            { box: leftBox, crop: [0, 0, 0.5, 1] },
          ]
        : [
            { box: leftBox, crop: [0, 0, 0.5, 1] },
            { box: rightBox, crop: [0.5, 0, 1, 1] },
          ];
    for (let subIndex = 0; subIndex < halves.length; subIndex++) {
      const [copied] = await out.copyPages(src, [srcIdx]);
      const half = halves[subIndex]!;
      if (copied) {
        copied.setCropBox(half.box.x, half.box.y, half.box.width, half.box.height);
        copied.setMediaBox(half.box.x, half.box.y, half.box.width, half.box.height);
        out.addPage(copied);
        pageMap.push({ pdfPage, subIndex, sourceCrop: half.crop });
      }
    }
  }

  const bytes = await out.save({ useObjectStreams: false });
  return { bytes, pageMap };
}
