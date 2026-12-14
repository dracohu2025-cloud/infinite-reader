/**
 * Trailer-style landing page: full-bleed real product footage, hard cuts, heavy poster type.
 * Copy and static markup for both locales, prerendered at build time.
 */

export type Locale = 'en' | 'zh-CN'

type Shot = {
  id: string
  /** media file name inside /media, without extension */
  media: string
  kind: 'image' | 'video'
  /** where the subject sits, so the crop keeps it on phones */
  focus: string
  /** caption placement: the subject decides whether the type sits above or below it */
  place: 'top' | 'bottom'
  /** caption column width and giant type size, tuned per shot so the type never hides the subject */
  col: string
  size: string
  /** light frames get black type on the bright interface instead of a dark scrim */
  tone?: 'light'
  label: string
  word: string
  line: string
  alt: string
}

type MontageFrame = { media: string; alt: string; fit?: 'cover' | 'contain' }

type Copy = {
  lang: string
  title: string
  description: string
  skip: string
  nav: { shelf: string; langLabel: string; watch: string }
  open: { wordmark: string; line: string; note: string; cue: string; frame: string }
  shots: Shot[]
  montage: { label: string; word: string; line: string; place: 'top' | 'bottom'; col: string; size: string; frames: MontageFrame[] }
  credits: { eyebrow: string; title: string; items: { name: string; text: string }[] }
  end: { eyebrow: string; word: string; line: string; primary: string; secondary: string; note: string; frame: string }
  footer: { tagline: string; about: string; privacy: string; terms: string; rights: string; demo: string }
}

const copy: Record<Locale, Copy> = {
  'zh-CN': {
    lang: 'zh-CN',
    title: 'Infinite Reader｜一本书，打开一个世界',
    description: '网页里的 EPUB 阅读器：仿真翻页、划线与 Markdown 笔记、AI 伴读、3D 阅读地图、章节思维导图与幻灯片。',
    skip: '跳到正文',
    nav: { shelf: '书架', langLabel: '界面语言', watch: '进入书架' },
    open: {
      wordmark: 'INFINITE READER',
      line: '一本书，打开一个世界。',
      note: '以下画面均为真实产品界面 · 演示内容为示例数据',
      cue: '向下滚动',
      frame: 'turn-curl',
    },
    shots: [
      { id: 'shelf', media: 'shelf', kind: 'image', focus: '50% 30%', place: 'bottom', col: '46vw', size: '7.4vw', label: '书架', word: '把书放进来。', line: '拖进 EPUB，就是你的书架。样书不登录也能读。', alt: 'Infinite Reader 书架界面' },
      { id: 'open', media: 'spread', kind: 'image', focus: '55% 50%', place: 'bottom', col: '46vw', size: '12vw', label: '翻开', word: '翻开。', line: '仿真双页，文字可选中、可复制、可搜索。', alt: '打开的中文书，仿真双页' },
      { id: 'turn', media: 'turn', kind: 'video', focus: '55% 50%', place: 'bottom', col: '46vw', size: '9vw', label: '翻页', word: '纸页会弯。', line: '每一页都由物理模拟驱动：卷曲、回弹、落页。', alt: '真实翻页过程的录屏' },
      { id: 'note', media: 'note', kind: 'image', focus: '55% 45%', place: 'bottom', col: '44vw', size: '10vw', label: '划线与笔记', word: '划一句，写一句。', line: '高亮、下划线、Markdown 行内笔记，后面的文字为它让路。', alt: '划线与行内 Markdown 笔记' },
      { id: 'ask', media: 'ask', kind: 'image', focus: '70% 45%', place: 'top', col: '34vw', size: '8vw', label: 'AI 伴读', word: '答案，带出处。', line: '自己翻目录、检索、连读原文，回答带引用，点一下翻回那一页。', alt: 'AI 伴读对话面板与引用' },
      { id: 'map', media: 'mindmap', kind: 'image', focus: '50% 50%', place: 'bottom', col: '40vw', size: '9.4vw', tone: 'light', label: '思维导图', word: '一章，一张图。', line: '章节思维导图与 16:9 幻灯片，生成一次，之后直接打开。', alt: '章节思维导图' },
      { id: 'atlas', media: 'atlas', kind: 'image', focus: '60% 50%', place: 'bottom', col: '34vw', size: '8vw', label: '阅读地图', word: '地方，上地球。', line: '从正文和插图识别地点，在 3D 地球上转动查看。', alt: '3D 阅读地图' },
    ],
    montage: {
      label: '蒙太奇',
      word: '字体、主题、全屏。',
      line: '多种字体、四种桌面主题、章节幻灯片、全屏与手机单页。界面会退到书后面。',
      place: 'bottom',
      col: '46vw',
      size: '4.2vw',
      frames: [
        { media: 'appearance', alt: '字体与主题面板' },
        { media: 'fullscreen', alt: '全屏阅读' },
        { media: 'slides', alt: '章节幻灯片' },
        { media: 'mobile', alt: '手机单页阅读', fit: 'contain' },
      ],
    },
    credits: {
      eyebrow: 'CREDITS',
      title: '全部功能',
      items: [
        { name: '仿真翻页', text: '物理驱动的纸页卷曲、回弹与落页' },
        { name: '俯仰视角', text: '从俯视到斜视，看见书的厚度与纸边' },
        { name: '字体与主题', text: '多种字体与四种桌面主题' },
        { name: '高亮与下划线', text: '六种颜色，随时回到原文' },
        { name: 'Markdown 行内笔记', text: '写在正文旁，后面的文字为它让路' },
        { name: '标签与回看', text: '用标签把相关想法串起来' },
        { name: '自动保存与云同步', text: '边写边存，登录后多设备同步' },
        { name: 'AI 伴读', text: '翻目录、检索、连读，带引用回答' },
        { name: '章节思维导图', text: '可展开、拖拽、缩放，保存后随时打开' },
        { name: '章节幻灯片', text: '把一章变成 16:9 演示页' },
        { name: '3D 阅读地图', text: '地球上的地点与地形' },
        { name: '出版元数据', text: '从 EPUB 提取书籍信息与书目' },
        { name: '离线本地模式', text: '不登录也能读，样书只存在本机' },
        { name: '手机阅读', text: '单页模式与触控手势' },
        { name: '全屏与适应屏幕', text: '让书占满视野' },
        { name: 'EPUB 导入', text: '把书拖进书架就能读' },
      ],
    },
    end: {
      eyebrow: '下一本书在等你',
      word: '翻开第一页。',
      line: '不用安装，打开浏览器就读。',
      primary: '进入书架',
      secondary: '打开样书',
      note: '演示画面使用示例数据，AI 功能为演示内容。',
      frame: 'spread',
    },
    footer: { tagline: '为你读过的书，和你成为的人。', about: '关于', privacy: '隐私政策', terms: '使用条款', rights: 'Infinite Reader', demo: '页面画面为真实产品界面，演示数据为示例。' },
  },
  en: {
    lang: 'en',
    title: 'Infinite Reader — A book opens. A world unfolds.',
    description: 'An EPUB reader in your browser: simulated page turns, highlights and Markdown notes, an AI reading companion, a 3D atlas, chapter mind maps and slides.',
    skip: 'Skip to content',
    nav: { shelf: 'Shelf', langLabel: 'Language', watch: 'Open your shelf' },
    open: {
      wordmark: 'INFINITE READER',
      line: 'A book opens. A world unfolds.',
      note: 'Every frame below is the real product · demo content uses sample data',
      cue: 'Scroll',
      frame: 'turn-curl',
    },
    shots: [
      { id: 'shelf', media: 'shelf', kind: 'image', focus: '50% 30%', place: 'bottom', col: '46vw', size: '8vw', label: 'Shelf', word: 'Bring your books.', line: 'Drop an EPUB on the shelf. Sample books need no account.', alt: 'The Infinite Reader shelf' },
      { id: 'open', media: 'spread', kind: 'image', focus: '55% 50%', place: 'bottom', col: '46vw', size: '10vw', label: 'Open', word: 'Open it.', line: 'A simulated two-page spread where the text stays selectable, copyable and searchable.', alt: 'An open book on the desk' },
      { id: 'turn', media: 'turn', kind: 'video', focus: '55% 50%', place: 'bottom', col: '46vw', size: '8vw', label: 'Page turns', word: 'Paper that bends.', line: 'Every leaf is driven by physics: it curls, springs back and lands.', alt: 'A recording of a real page turn' },
      { id: 'note', media: 'note', kind: 'image', focus: '55% 45%', place: 'bottom', col: '44vw', size: '6.4vw', label: 'Highlights & notes', word: 'Mark a line. Write beside it.', line: 'Highlights, underlines and Markdown notes sit under the passage, and the text reflows around them.', alt: 'A highlight with an inline Markdown note' },
      { id: 'ask', media: 'ask', kind: 'image', focus: '70% 45%', place: 'top', col: '34vw', size: '5.2vw', label: 'AI companion', word: 'Ask it. It cites the book.', line: 'It searches the book, reads the source and answers with citations that jump back to the page.', alt: 'The AI companion panel with citations' },
      { id: 'map', media: 'mindmap', kind: 'image', focus: '50% 50%', place: 'bottom', col: '44vw', size: '6.4vw', tone: 'light', label: 'Mind maps', word: 'One chapter, one map.', line: 'Chapter mind maps and 16:9 slides, generated once and saved for later.', alt: 'A chapter mind map' },
      { id: 'atlas', media: 'atlas', kind: 'image', focus: '60% 50%', place: 'bottom', col: '40vw', size: '5.8vw', label: 'Reading atlas', word: 'The places, on a globe.', line: 'Places in the text and the illustrations are recognised and shown on a 3D globe.', alt: 'The 3D reading atlas' },
    ],
    montage: {
      label: 'Montage',
      word: 'Fonts. Themes. Fullscreen.',
      line: 'Several faces, four desk themes, chapter slides, fullscreen and a phone layout. The interface steps behind the book.',
      place: 'bottom',
      col: '46vw',
      size: '3.2vw',
      frames: [
        { media: 'appearance', alt: 'Fonts and themes panel' },
        { media: 'fullscreen', alt: 'Fullscreen reading' },
        { media: 'slides', alt: 'Chapter slides' },
        { media: 'mobile', alt: 'Phone reading', fit: 'contain' },
      ],
    },
    credits: {
      eyebrow: 'CREDITS',
      title: 'Everything else',
      items: [
        { name: 'Simulated page turns', text: 'Physics-driven curl, rebound and landing' },
        { name: 'Viewing pitch', text: 'From top-down to oblique: see the thickness' },
        { name: 'Fonts & themes', text: 'Several faces and four desk themes' },
        { name: 'Highlights & underlines', text: 'Six colours, always a click from the source' },
        { name: 'Inline Markdown notes', text: 'Beside the passage, with the text reflowing' },
        { name: 'Tags & revisit', text: 'Connect related ideas through tags' },
        { name: 'Auto-save & sync', text: 'Saved as you type, synced once signed in' },
        { name: 'AI companion', text: 'Reads the contents, searches, answers with citations' },
        { name: 'Chapter mind maps', text: 'Unfold, drag and zoom; saved for later' },
        { name: 'Chapter slides', text: 'A chapter as a 16:9 deck' },
        { name: '3D reading atlas', text: 'Places and terrain on a globe' },
        { name: 'Bibliographic metadata', text: 'Book details extracted from the EPUB' },
        { name: 'Offline local mode', text: 'Read without an account; samples stay on device' },
        { name: 'Phone reading', text: 'Single-page mode and touch gestures' },
        { name: 'Fullscreen & fit', text: 'Give the book the whole screen' },
        { name: 'EPUB import', text: 'Drop a book on the shelf and read' },
      ],
    },
    end: {
      eyebrow: 'Your next book is waiting',
      word: 'Turn the first page.',
      line: 'Nothing to install. Open a browser and read.',
      primary: 'Open your shelf',
      secondary: 'Try a sample book',
      note: 'Demo frames use sample data; AI features show demo content.',
      frame: 'spread',
    },
    footer: { tagline: 'For the books you read. And the person you become.', about: 'About', privacy: 'Privacy Policy', terms: 'Terms of Use', rights: 'Infinite Reader', demo: 'Frames are the real product; demo data is illustrative.' },
  },
}

const esc = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const pad = (n: number) => String(n).padStart(2, '0')

const Arrow = () => '<svg class="arrow" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 12h15m-6-6 6 6-6 6"/></svg>'

/** Per-shot composition, shared by the shots and the montage. */
const stage = (s: { focus: string; place: 'top' | 'bottom'; col: string; size: string; tone?: 'light' }) =>
  `data-place="${s.place}"${s.tone ? ` data-tone="${s.tone}"` : ''} style="--focus:${s.focus};--col:${s.col};--size:${s.size}"`

export function meta(locale: Locale) {
  const c = copy[locale]
  return { title: c.title, description: c.description, lang: c.lang }
}

export function render(locale: Locale): string {
  const c = copy[locale]
  const lang = (path: string) => `${path}${path.includes('?') ? '&' : '?'}lang=${locale}`
  const shelf = lang('/shelf')
  const sample = lang(`/shelf?sample=${locale === 'zh-CN' ? 'zh' : 'alice'}`)
  const other: Locale = locale === 'zh-CN' ? 'en' : 'zh-CN'
  const base = '/landing-trailer/media'
  const total = c.shots.length + 2

  const shots = c.shots
    .map((shot, index) => {
      const media = shot.kind === 'video'
        ? `<video class="frame-media" src="${base}/${shot.media}.webm" poster="${base}/${shot.media}-curl.webp" autoplay muted loop playsinline preload="metadata"></video>`
        : `<img class="frame-media" src="${base}/${shot.media}.webp" alt="${esc(shot.alt)}" loading="${index === 0 ? 'eager' : 'lazy'}" decoding="async">`
      const backdrop = shot.kind === 'video' ? `${shot.media}-curl` : shot.media
      return `<section class="shot" id="shot-${shot.id}" data-shot="${index + 1}" data-name="${esc(shot.label)}" ${stage(shot)}>
  <figure class="frame" style="--src:url(${base}/${backdrop}.webp)">${media}</figure>
  <div class="scrim" aria-hidden="true"></div>
  <div class="caption">
    <p class="shot-tag"><span>SHOT ${pad(index + 1)}</span><i></i>${esc(shot.label)}</p>
    <h2 class="giant">${esc(shot.word)}</h2>
    <p class="shot-line">${esc(shot.line)}</p>
  </div>
</section>`
    })
    .join('\n')

  const montageFrames = c.montage.frames
    .map((frame, index) => `<img class="frame-media montage-frame" data-frame="${index}"${index === 0 ? ' data-on' : ''}${frame.fit ? ` data-fit="${frame.fit}"` : ''} src="${base}/${frame.media}.webp" alt="${esc(frame.alt)}" loading="lazy" decoding="async">`)
    .join('')

  const credits = c.credits.items
    .map((item, index) => `<li><span class="credit-no">${pad(index + 1)}</span><h3>${esc(item.name)}</h3><p>${esc(item.text)}</p></li>`)
    .join('')

  return `<a class="skip" href="#main">${esc(c.skip)}</a>
<div class="bar bar-top">
  <a class="brand" href="${lang('/')}">INFINITE READER</a>
  <p class="bar-shot" aria-live="off"><span data-shot-label>SHOT 00</span><i></i><span data-shot-name>${esc(c.open.wordmark)}</span></p>
  <div class="bar-actions">
    <a class="lang" href="/?lang=${other}" hreflang="${other}">${other === 'en' ? 'EN' : '中文'}</a>
    <a class="bar-cta" href="${shelf}">${esc(c.nav.watch)}${Arrow()}</a>
  </div>
</div>

<main id="main">
  <section class="title-card" data-shot="0" data-name="${esc(c.open.wordmark)}">
    <figure class="card-frame" aria-hidden="true"><img src="${base}/${c.open.frame}.webp" alt="" decoding="async"></figure>
    <p class="title-note">${esc(c.open.note)}</p>
    <h1 class="wordmark">${esc(c.open.wordmark)}</h1>
    <p class="title-line">${esc(c.open.line)}</p>
    <p class="cue"><span>${esc(c.open.cue)}</span><i></i></p>
  </section>

${shots}

  <section class="shot shot-montage" id="shot-montage" data-shot="${c.shots.length + 1}" data-name="${esc(c.montage.label)}" ${stage({ ...c.montage, focus: '50% 50%' })}>
    <figure class="frame montage" style="--src:url(${base}/${c.montage.frames[0].media}.webp)">${montageFrames}</figure>
    <div class="scrim" aria-hidden="true"></div>
    <div class="caption">
      <p class="shot-tag"><span>SHOT ${pad(c.shots.length + 1)}</span><i></i>${esc(c.montage.label)}</p>
      <h2 class="giant">${esc(c.montage.word)}</h2>
      <p class="shot-line">${esc(c.montage.line)}</p>
    </div>
  </section>

  <section class="credits" id="credits" data-shot="${total}" data-name="${esc(c.credits.eyebrow)}">
    <p class="eyebrow">${esc(c.credits.eyebrow)}</p>
    <h2>${esc(c.credits.title)}</h2>
    <ul class="credit-list">${credits}</ul>
  </section>

  <section class="end-card" id="end" data-shot="${total + 1}" data-name="${esc(c.end.eyebrow)}">
    <figure class="card-frame" aria-hidden="true"><img src="${base}/${c.end.frame}.webp" alt="" loading="lazy" decoding="async"></figure>
    <p class="eyebrow">${esc(c.end.eyebrow)}</p>
    <h2 class="giant">${esc(c.end.word)}</h2>
    <p class="end-line">${esc(c.end.line)}</p>
    <div class="end-actions">
      <a class="btn btn-hot" href="${shelf}">${esc(c.end.primary)}${Arrow()}</a>
      <a class="btn btn-line" href="${sample}">${esc(c.end.secondary)}${Arrow()}</a>
    </div>
    <p class="end-note">${esc(c.end.note)}</p>
  </section>
</main>

<div class="bar bar-bottom" aria-hidden="true">
  <p class="timecode" data-timecode>00:00</p>
  <div class="reel"><span data-reel></span></div>
  <p class="bar-count"><span data-count>00</span> / <span data-total>${pad(total + 2)}</span></p>
</div>

<footer class="footer">
  <a class="brand" href="${lang('/')}">INFINITE READER</a>
  <p>${esc(c.footer.tagline)}</p>
  <nav aria-label="${esc(c.footer.about)}"><a href="${lang('/about')}">${esc(c.footer.about)}</a><a href="${lang('/privacy')}">${esc(c.footer.privacy)}</a><a href="${lang('/terms')}">${esc(c.footer.terms)}</a></nav>
  <small>${esc(c.footer.demo)} · © ${new Date().getFullYear()} ${esc(c.footer.rights)}</small>
</footer>`
}
