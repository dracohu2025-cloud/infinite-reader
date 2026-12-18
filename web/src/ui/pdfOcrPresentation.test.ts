import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PdfOcrState } from '../../../shared/pdfOcr.ts'
import { derivePdfOcrViewModel, reRunActionKey } from './pdfOcrPresentation.ts'

const readyJob: PdfOcrState = {
  status: 'ready',
  totalPages: 260,
  completedPages: 260,
  totalBatches: 17,
  completedBatches: 17,
  estimatedCredits: 350,
  chargedCredits: 350,
  hasOcrDoc: true,
}

test('completed OCR keeps re-run controls collapsed, never highlights re-OCR, and prioritizes continuing in original mode', () => {
  const collapsed = derivePdfOcrViewModel({
    isCloudBook: true,
    jobState: readyJob,
    hasOcrDoc: true,
    reOcrOpen: false,
    scope: 'all',
    needsBillingAction: false,
  })
  assert.equal(collapsed.phase, 'ready')
  assert.equal(collapsed.showReOcrControls, false)
  assert.equal(collapsed.primaryAction, 'continue_reading')
  assert.equal(collapsed.highlightStartButton, false)

  const expandedReOcr = derivePdfOcrViewModel({
    isCloudBook: true,
    jobState: readyJob,
    hasOcrDoc: true,
    reOcrOpen: true,
    scope: 'ranges',
    needsBillingAction: false,
  })
  assert.equal(expandedReOcr.phase, 'ready')
  assert.equal(expandedReOcr.showReOcrControls, true)
  assert.equal(expandedReOcr.primaryAction, 'continue_reading')
  assert.equal(expandedReOcr.highlightStartButton, false)
})

test('initial and paused OCR states highlight only the first start or resume path and adapt re-run labels to scope', () => {
  const initial = derivePdfOcrViewModel({
    isCloudBook: true,
    jobState: null,
    hasOcrDoc: false,
    reOcrOpen: false,
    scope: 'all',
    needsBillingAction: false,
  })
  assert.equal(initial.phase, 'setup')
  assert.equal(initial.showReOcrControls, true)
  assert.equal(initial.primaryAction, 'start_ocr')
  assert.equal(initial.highlightStartButton, true)

  const paused = derivePdfOcrViewModel({
    isCloudBook: true,
    jobState: { ...readyJob, status: 'canceled', completedPages: 64, completedBatches: 4, hasOcrDoc: false },
    hasOcrDoc: false,
    reOcrOpen: false,
    scope: 'all',
    needsBillingAction: false,
  })
  assert.equal(paused.phase, 'setup')
  assert.equal(paused.canResumeJob, true)
  assert.equal(paused.primaryAction, 'resume_ocr')
  assert.equal(paused.highlightStartButton, false)

  assert.equal(reRunActionKey('all', false), '重新识别全书')
  assert.equal(reRunActionKey('missing_only', false), '识别未提取页')
  assert.equal(reRunActionKey('ranges', false), '重新识别所选页码')
  assert.equal(reRunActionKey('all', true), '重新开始识别')
})
