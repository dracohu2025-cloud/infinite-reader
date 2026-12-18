import type { OcrScope, PdfOcrState } from '../../../shared/pdfOcr.ts'

export interface PdfOcrViewModel {
  phase: 'unauthenticated' | 'running' | 'ready' | 'setup'
  running: boolean
  ready: boolean
  paused: boolean
  canResumeJob: boolean
  /** Expand scope/split/estimate controls automatically when OCR is incomplete or explicitly opened. */
  showReOcrControls: boolean
  /** Primary bottom-right CTA action; completed OCR never promotes re-OCR as primary. */
  primaryAction: 'continue_reading' | 'resume_ocr' | 'start_ocr' | 'billing'
  /** Only highlight the start/re-run button before OCR succeeds; post-OCR re-runs stay secondary. */
  highlightStartButton: boolean
  reRunScope: OcrScope
}

export function derivePdfOcrViewModel(input: {
  isCloudBook: boolean
  jobState: PdfOcrState | null
  hasOcrDoc: boolean
  reOcrOpen: boolean
  scope: OcrScope
  needsBillingAction: boolean
}): PdfOcrViewModel {
  const { isCloudBook, jobState, hasOcrDoc, reOcrOpen, scope, needsBillingAction } = input
  if (!isCloudBook) {
    return {
      phase: 'unauthenticated',
      running: false,
      ready: false,
      paused: false,
      canResumeJob: false,
      showReOcrControls: false,
      primaryAction: 'continue_reading',
      highlightStartButton: false,
      reRunScope: scope,
    }
  }
  const running = jobState?.status === 'running'
  const paused = jobState?.status === 'canceled' || jobState?.status === 'failed' || jobState?.status === 'interrupted'
  const ready = jobState?.status === 'ready' || hasOcrDoc
  const canResumeJob = Boolean(paused && jobState && jobState.completedBatches < jobState.totalBatches)

  if (running) {
    return {
      phase: 'running',
      running: true,
      ready,
      paused: false,
      canResumeJob: false,
      showReOcrControls: false,
      primaryAction: 'continue_reading',
      highlightStartButton: false,
      reRunScope: scope,
    }
  }

  if (ready && !paused && !canResumeJob) {
    return {
      phase: 'ready',
      running: false,
      ready: true,
      paused: false,
      canResumeJob: false,
      showReOcrControls: reOcrOpen,
      primaryAction: 'continue_reading',
      highlightStartButton: false,
      reRunScope: scope,
    }
  }

  return {
    phase: 'setup',
    running: false,
    ready,
    paused,
    canResumeJob,
    showReOcrControls: true,
    primaryAction: needsBillingAction ? 'billing' : canResumeJob ? 'resume_ocr' : 'start_ocr',
    highlightStartButton: !ready && !canResumeJob && !needsBillingAction,
    reRunScope: scope,
  }
}

export function reRunActionKey(scope: OcrScope, isRestartFromPause: boolean): string {
  if (isRestartFromPause) return '重新开始识别'
  if (scope === 'missing_only') return '识别未提取页'
  if (scope === 'ranges') return '重新识别所选页码'
  return '重新识别全书'
}
