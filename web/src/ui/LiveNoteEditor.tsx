import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Editor, defaultValueCtx, editorViewCtx, editorViewOptionsCtx, parserCtx, remarkStringifyOptionsCtx, rootCtx, serializerCtx } from '@milkdown/kit/core'
import { commonmark, imageSchema, remarkPreserveEmptyLinePlugin } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { clipboard } from '@milkdown/kit/plugin/clipboard'
import { history } from '@milkdown/kit/plugin/history'
import { Plugin, Selection } from '@milkdown/kit/prose/state'
import { $nodeSchema, $prose } from '@milkdown/kit/utils'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { noteLink } from '../book/noteMarkdown'
import { openPassageAnchorHref, parsePassageAnchor } from '../book/passageAnchor'
import { t, useLocale } from '../i18n'
import './note-markdown.css'
import './live-note-editor.css'

const externalChange = 'note:external-change'
// Standard Markdown blank lines, not HTML <br> placeholders in saved notes.
const noteCommonmark = commonmark.filter(plugin => !remarkPreserveEmptyLinePlugin.includes(plugin))
const empty = (doc: ProseNode) => doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && doc.firstChild.content.size === 0

function collectMdastText(node: unknown): string {
  if (!node || typeof node !== 'object') return ''
  const rec = node as { value?: unknown; children?: unknown[] }
  if (typeof rec.value === 'string') return rec.value
  return Array.isArray(rec.children) ? rec.children.map(collectMdastText).join('') : ''
}

function openAnchorElement(target: EventTarget | null): boolean {
  const anchorEl = target instanceof Element ? target.closest('[data-passage-anchor]') : null
  if (!anchorEl) return false
  const raw = anchorEl.getAttribute('data-passage-anchor') ?? ''
  const href = openPassageAnchorHref(raw, typeof window !== 'undefined' ? window.location.origin : undefined)
  if (!href) return false
  window.open(href, '_blank', 'noopener,noreferrer')
  return true
}

const passageAnchorSchema = $nodeSchema('passageAnchor', () => ({
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  draggable: false,
  marks: '',
  attrs: {
    href: { default: '', validate: 'string' },
    label: { default: '', validate: 'string' },
  },
  parseDOM: [
    {
      tag: 'span[data-passage-anchor]',
      priority: 60,
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) return false
        const parsed = parsePassageAnchor(dom.getAttribute('data-passage-anchor') ?? '')
        if (!parsed) return false
        return { href: parsed.url, label: dom.getAttribute('data-passage-label') ?? '' }
      },
    },
    {
      tag: 'a[href]',
      priority: 60,
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) return false
        const raw = dom.getAttribute('data-passage-anchor') ?? dom.getAttribute('href') ?? ''
        const parsed = parsePassageAnchor(raw)
        if (!parsed) return false
        return {
          href: parsed.url,
          label: dom.getAttribute('data-passage-label') || dom.textContent?.trim() || parsed.url,
        }
      },
    },
  ],
  toDOM: (node) => {
    const label = String(node.attrs.label || node.attrs.href || t('书籍段落锚点'))
    const tip = t('在新标签页打开：{0}', label)
    return [
      'span',
      {
        class: 'note-passage-anchor',
        role: 'link',
        tabindex: '0',
        contenteditable: 'false',
        'data-passage-anchor': String(node.attrs.href || ''),
        'data-passage-label': label,
        title: tip,
        'aria-label': tip,
      },
      ['span', { class: 'note-passage-anchor-glyph', 'aria-hidden': 'true' }],
    ]
  },
  parseMarkdown: {
    match: (node) => node.type === 'link' && typeof node.url === 'string' && parsePassageAnchor(node.url) !== null,
    runner: (state, node, type) => {
      const url = node.url as string
      const parsed = parsePassageAnchor(url)
      const label = collectMdastText(node).trim() || (parsed?.url ?? url)
      state.addNode(type, { href: parsed?.url ?? url, label })
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'passageAnchor',
    runner: (state, node) => {
      const url = String(node.attrs.href || '')
      const label = String(node.attrs.label || '') || url
      state.openNode('link', undefined, { url }).addNode('text', undefined, label).closeNode()
    },
  },
}))

export interface LiveNoteEditorHandle { focus(): void }
/** Milkdown owns parsing, input rules, caret movement, lists, history and composition.
 * This adapter only connects it to note storage, local UI preferences and shortcuts. */
export function LiveNoteEditor({ value, onChange, onClose, ref }: {
  value: string; onChange(value: string): void; onClose(): void; ref?: Ref<LiveNoteEditorHandle>
}) {
  const locale = useLocale()
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<Editor | null>(null)
  const fallback = useRef<HTMLTextAreaElement>(null)
  const callbacks = useRef({ onChange, onClose })
  const source = useRef(value)
  const wantedFocus = useRef(false)
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => { callbacks.current = { onChange, onClose } }, [onChange, onClose])
  useImperativeHandle(ref, () => ({ focus() {
    wantedFocus.current = true
    if (fallback.current) fallback.current.focus()
    else editor.current?.action(ctx => ctx.get(editorViewCtx).focus())
  } }), [])

  useLayoutEffect(() => {
    let disposed = false
    const openingSource = source.current
    const instance = Editor.make().config(ctx => {
      ctx.set(rootCtx, host.current)
      ctx.set(defaultValueCtx, openingSource)
      ctx.update(remarkStringifyOptionsCtx, options => ({ ...options, bullet: '-' as const, emphasis: '*' as const, fences: true }))
      // Notes have always shown image links instead of fetching remote images.
      ctx.update(imageSchema.key, previous => context => ({ ...previous(context), toDOM(node) {
        const label = node.attrs.alt || node.attrs.src
        const href = noteLink(node.attrs.src)
        return href ? ['a', { href, target: '_blank', rel: 'noopener noreferrer', 'data-note-image': '' }, label] : ['span', label]
      } }))
      ctx.set(editorViewOptionsCtx, {
        attributes: { class: 'note-rich-content note-markdown', role: 'textbox', 'aria-label': t('Note text'), 'aria-multiline': 'true', 'data-placeholder': t('Write a note…'), spellcheck: 'true' },
        handleKeyDown(view, event) {
          if (event.isComposing || view.composing || event.key === 'Process') return false
          if (event.key === 'Escape' || ((event.metaKey || event.ctrlKey) && event.key === 'Enter')) {
            event.preventDefault(); callbacks.current.onClose(); return true
          }
          return false
        },
        dispatchTransaction(this: EditorView, transaction) {
          const result = this.state.applyTransaction(transaction)
          this.updateState(result.state)
          // Selection/format preference changes must not rewrite an existing note.
          if (disposed || !editor.current || !transaction.docChanged || transaction.getMeta(externalChange) || !result.transactions.length) return
          const markdown = empty(result.state.doc) ? '' : ctx.get(serializerCtx)(result.state.doc).replace(/\n$/, '')
          if (markdown !== source.current) { source.current = markdown; callbacks.current.onChange(markdown) }
        },
      })
    }).use(noteCommonmark).use(gfm).use(passageAnchorSchema).use(history).use(clipboard).use($prose(ctx => new Plugin({
      props: {
        handleDOMEvents: {
          click(_view, event) {
            if (!openAnchorElement(event.target)) return false
            event.preventDefault()
            event.stopPropagation()
            return true
          },
          keydown(_view, event) {
            if (event.key !== 'Enter' && event.key !== ' ') return false
            if (!openAnchorElement(event.target)) return false
            event.preventDefault()
            event.stopPropagation()
            return true
          },
        },
        handlePaste(view, event) {
          const text = event.clipboardData?.getData('text/plain')?.trim()
          if (!text || !text.startsWith('/book/')) return false
          const parsed = parsePassageAnchor(text)
          if (!parsed) return false
          const nodeType = passageAnchorSchema.type(ctx)
          view.dispatch(view.state.tr.replaceSelectionWith(nodeType.create({ href: parsed.url, label: parsed.url })))
          event.preventDefault()
          return true
        },
      },
      filterTransaction(transaction) {
        return !transaction.docChanged || !!transaction.getMeta(externalChange) || ctx.get(serializerCtx)(transaction.doc).replace(/\n$/, '').length <= 10000
      },
    })))
    void instance.create().then(() => {
      if (disposed) { void instance.destroy(); return }
      editor.current = instance
      instance.action(ctx => {
        const view = ctx.get(editorViewCtx)
        if (source.current !== openingSource) {
          const doc = ctx.get(parserCtx)(source.current)
          if (doc) view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content).setMeta(externalChange, true).setMeta('addToHistory', false))
        }
        view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)))
        if (wantedFocus.current) view.focus()
      })
    }).catch(error => {
      if (import.meta.env.DEV) console.error('Note editor initialization failed', error)
      if (!disposed) setFailed(true) // Keep all original text editable if a legacy document cannot be parsed.
    })
    return () => {
      disposed = true
      editor.current = null
      if (instance.status === 'Created') void instance.destroy()
    }
  }, [])

  useLayoutEffect(() => {
    editor.current?.action(ctx => {
      const view = ctx.get(editorViewCtx)
      view.setProps({ attributes: { class: 'note-rich-content note-markdown', role: 'textbox', 'aria-label': t('Note text'), 'aria-multiline': 'true', 'data-placeholder': t('Write a note…'), spellcheck: 'true' } })
    })
  }, [locale])
  useLayoutEffect(() => {
    if (source.current === value) return
    source.current = value
    editor.current?.action(ctx => {
      const view = ctx.get(editorViewCtx), doc = ctx.get(parserCtx)(value)
      if (doc) view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content).setMeta(externalChange, true).setMeta('addToHistory', false))
    })
  }, [value])
  return <div className="note-live-editor" data-note-live-editor data-note-engine="milkdown" onMouseDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    <div ref={host} className="note-rich-host" hidden={failed} />
    {failed && <>
      <p className="hint" role="status">{t('This note could not be opened in the rich editor. Your Markdown is preserved below.')}</p>
      <textarea ref={fallback} autoFocus value={value} maxLength={10000} aria-label={t('Note text')} onChange={event => { source.current = event.target.value; onChange(event.target.value) }} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.key === 'Enter')) { event.preventDefault(); onClose() }
      }} />
    </>}
  </div>
}
