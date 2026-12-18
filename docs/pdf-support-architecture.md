# PDF 导入、识别与渲染架构设计（全场景完整版）

文档日期：2026-12-18  
状态：架构方案待确认（已覆盖全场景边界；确认后进入 Phase 1 实施）

## 1. 背景与核心目标

Infinite Reader 当前围绕 EPUB 电子书构建了完整的 3D 仿真书页阅读、划线与行内 Markdown 笔记、句读、AI 伴读（全书与跨书 RAG）、阅读地图、章节思维导图、章节幻灯片、书单提取及离线 PWA 体系。

真实世界中的 PDF 形态远不止“精排数字版 / 纯扫描版”二元划分，而是呈现**五大核心形态 + 多类版式/工程边界**：

1. **情况 1 — 良好排版的数字原生 PDF**（学术论文、精排电子书、技术手册、报告）：保留原版版面（多栏、公式、图表、排版美感）保真渲染到 3D 仿真书页，叠加精准对齐的透明文本层实现划词、高亮/下划线、AI 伴读与全书检索。
2. **情况 1.5 — 干净文本层但版面不适读的 PDF（数字原生免 OCR 智能重排）**（网页打印稿、Word 导出稿、小字号密排论文在手机端阅读）：无需花 Credits 走图像 OCR，直接利用已提取的文本层与几何结构免费重建为流式重排视图。
3. **情况 2 — 需 OCR 预处理后再排版的 PDF**（纯扫描书、影印古籍、无文本层、CMap 乱码损坏，以及**“伪文本层”双层扫描 PDF** — 表面带旧版粗糙隐藏 OCR 层、实则错字连篇且框位漂移）：接入专用文档解析 / OCR API（Credits 计费）识别版面结构，经后处理组装为标准结构化文档，接入 Infinite Reader 现有排版引擎重排，并支持随时与原版页对照切换。
4. **情况 3 — 混合型 PDF（Hybrid）**（同一本书中大部分页为数字原生文本，少数页为扫描古地图、书信影印、版权页或补扫章节）：按**页级健康度掩码**标记缺字页，支持**仅对扫描/异常页或指定页码范围做定向 OCR**，避免整本重复付费。
5. **情况 4 — 特殊装订与视觉主导型 PDF**：
   - **双页拼扫（2-up Spread Scan）与一镜到底超长页（`h/w > 3`）**：通过逻辑页映射层虚拟拆页/切片，避免“同屏四页”或“缩成一条线”，并在送 OCR 前按中缝拆开；
   - **竖排与右开本（RTL：古籍线装、台港繁中直排、日文书、漫画）**：支持竖排文本列顺序、右开本 3D 翻页方向与句读定位；
   - **非连续视觉型（PPT 幻灯片、画册、绘本、漫画、巨幅图纸）**：自动适配单页展示或全出血低透墨画册模式，绝不误弹 OCR 引导。

### 核心工程原则

- **导入即读，绝不阻塞**：任何合法 PDF（含纯扫描版、双页拼扫、本地离线模式、Free 套餐用户）打开后都能通过客户端 `pdf.js` 立即在 3D 书页中以原版翻阅。
- **显式确认，绝不静默扣费**：OCR 与范围识别在启动前必先给出精确页数与 Credits 预估，由用户确认触发；按批次幂等结算，支持取消与断点续跑，不重复计费。
- **逻辑页与物理页解耦**：引入 `LogicalPageSpec` 映射层，使双页拼扫拆分、超长页切片、印刷逻辑页码（`Page Labels`）与右开本（RTL）镜像在纹理渲染、文本层、标注和 OCR 间完全一致。
- **单源结构化产物复用**：引入统一的 Canonical 结构化文档 `ir-doc.v1.json`，使重排阅读与全部后端 AI 能力（RAG、思维导图、幻灯片、书单、阅读地图、书目信息）共享同一数据契约。
- **严守 Cloudflare Workers 128 MB 内存红线**：后端 PDF 文本提取采用 `R2 Range` 驱动按需流式读（跳过图片解码）+ Queue 分批；OCR 采用短时签名 URL + 页范围参数零内存搬运。
- **零侵入 EPUB 体验与包体积**：`pdfjs-dist`、`pdf.worker.mjs` 与自托管 `cmaps/` 仅在打开 PDF 时动态加载。

---

## 2. 核心概念模型：格式、文档画像、版式变换与阅读模式

将原先容易耦合的状态拆分为四个正交维度：

| 维度 | 字段 | 可选值 | 职责 |
| --- | --- | --- | --- |
| **源文件格式** | `format` | `'epub' \| 'pdf'` | 原始文件归档与解析入口 |
| **PDF 内容画像** | `pdfProfile` | `'digital_good' \| 'digital_garbled' \| 'scanned_image' \| 'scanned_with_ocr_layer' \| 'hybrid' \| 'slide_landscape' \| 'image_heavy' \| 'encrypted' \| null` | 导入/解析阶段自动判定（含页级异常页列表），驱动索引策略与 OCR 引导 |
| **版式呈现参数** | `pdfPresentation` | `{ readingDirection: 'ltr' \| 'rtl'; writingMode: 'horizontal' \| 'vertical_rl'; pageSplit: 'auto' \| 'none' \| 'spread_ltr' \| 'spread_rtl' \| 'tall_strip'; spreadParity: 'cover_right' \| 'paired' \| 'single_sheet'; scanEnhance: 'off' \| 'clean_paper' }` | 仅影响逻辑页映射与原版 3D 呈现，不改原始 PDF；支持自动检测与用户手动覆盖 |
| **当前阅读模式** | `readingMode` | `'original' \| 'reflow'` | EPUB 恒为 `'reflow'`；PDF 支持 `'original'` 与 `'reflow'`（免 OCR 文本重排或高精度 OCR 重排）切换 |

### 全场景端到端流转

```mermaid
flowchart TD
    Upload["用户导入 PDF (上传 / 拖拽 / 本地模式)"] --> Magic["格式与加密检测 (%PDF- / User & Owner Password)"]
    Magic -->|"需打开密码"| Unlock["前端内存临时解锁 (不存明文密码)"]
    Magic -->|"可读 PDF"| Probe["前端 & 后端统一探针 (shared/pdfProfile.ts)"]
    Unlock --> Probe

    Probe --> PageMap["构建 LogicalPageMap (双页拼扫拆页 / 超长页切片 / RTL 镜像 / Page Labels)"]
    PageMap --> RenderNow["立即可在 3D 书页进入 Original 原版阅读 (pdf.js + Zoom LOD)"]

    Probe -->|"digital_good (情况 1)"| TextExtract["后端 R2 Range 轻量提取文本层与几何结构 (免费)"]
    TextExtract --> TextDoc["生成 text-layer.v1.json 存 R2"]
    TextDoc --> RAG["分块写入 D1 chunks + BGE-M3 向量化"]
    TextDoc -.->|"情况 1.5: 免费文本层结构重排"| FreeReflow["免 OCR 重排视图 (0 Credits)"]

    Probe -->|"scanned_image / digital_garbled / scanned_with_ocr_layer (情况 2)"| PromptOCR["提示画像 + 预估页数与 Credits (含旧 OCR 层质量预警)"]
    Probe -->|"hybrid (情况 3: 局部缺字页)"| PartialOCR["提示仅识别缺失/扫描页 (Selective Page OCR)"]
    Probe -->|"slide_landscape / image_heavy (情况 4)"| VisualMode["单页幻灯片 / 低透墨画册模式 (不误弹 OCR 引导)"]

    PromptOCR -->|"用户确认启动全书/选定范围 OCR"| OcrQueue["Cloudflare Queue 分批调用 OcrProvider API"]
    PartialOCR -->|"用户确认仅识别缺字页"| OcrQueue
    OcrQueue --> Assemble["后处理: 去页眉页脚/水印 / 跨页缝合 / 竖排规整 / 目录与插图重建"]
    Assemble --> OcrDoc["生成 ocr.v1.json (+ 局部合并数字页) 存 R2"]
    OcrDoc --> ReflowView["自动升级至 Reflow 重排模式 (复用 layout.ts + 行内笔记 + 句读)"]
    OcrDoc --> RAG
    ReflowView <-->|"工具栏原版/重排双向对照 (sourcePage 同步)"| RenderNow
    FreeReflow <-->|"工具栏原版/重排双向对照"| RenderNow

    RAG --> AIFeatures["AI 伴读 / 跨书检索 / 思维导图 / 幻灯片 / 书单 / 阅读地图"]
```

---

## 3. PDF 全场景自动检测与分类引擎（`shared/pdfProfile.ts`）

判定逻辑必须同时识别文本健康度、隐藏伪文本层、多页拼扫、竖排方向、幻灯片比例和单页级异常，不能仅凭 `text.length > 0` 一刀切。

### 3.1 采样与特征提取

- **整书抽样**：对总页数 `N` 的 PDF，均匀抽取最多 `24` 页（`N > 10` 时避开首尾封面页）；后端全量提取时则产出精确的**逐页健康度列表**。
- **单页特征集合**：
  1. `validChars`：去除空白与控制符后的有效字符数。
  2. `garbageRatio`：`\uFFFD`、非法控制符、私用区 PUA（`U+E000..U+F8FF`、`U+F0000..U+FFFFD`）、高频 CID/mojibake 占比。
  3. `invisibleTextRatio`（核心鉴别**伪文本层**）：通过 `pdf.js` 操作流检测渲染模式 `OPS.setTextRenderingMode === 3`（不可见文字）所占字符比例，或检测文本被全幅不透明光栅图覆盖的比例。
  4. `fullPageImageRatio`：单页最大光栅图像绘制区域占页面面积的比例（$\ge 0.75$ 判定为整页扫描底图）。
  5. `aspectRatio`（`w / h`）与几何异常：
     - `w / h > 1.25`：进一步区分 **双页拼扫**（存在中轴装订暗影/纵向空白谷 + 双侧页边距）vs **横版幻灯片**（16:9 / 4:3 均匀布局、低文字密度、无中缝影）。
     - `h / w > 3.0`：判定为**网页一镜到底超长页**。
  6. `writingDirectionHint`：优先读取 PDF `/ViewerPreferences /Direction`（`/R2L` 表示右开本）；辅以文本项坐标向量检测（单字沿 Y 轴向下成列、列沿 X 轴从右向左排列 → `vertical_rl`）。

### 3.2 分类决策矩阵

| `pdfProfile` | 判定条件 | 推荐默认行为 |
| --- | --- | --- |
| `digital_good` | 有效页占比 $\ge 0.85$，`garbageRatio < 0.03`，`invisibleTextRatio < 0.25` | **情况 1**：免费提取文本层建 RAG 索引；3D 原版立即可划词/标注；提供“免费文本重排（情况 1.5）”与“AI 精排”可选入口 |
| `hybrid` | 有效数字页占比在 `[0.25, 0.85)` 之间（或存在 $\ge 2$ 页无字扫描补页/图表页） | **情况 3**：免费索引已有干净数字页；记录 `missingTextPages[]`，提供**「仅识别缺字页（Selective OCR）」**省钱方案 |
| `scanned_with_ocr_layer` | `fullPageImageRatio >= 0.75` 且 `invisibleTextRatio >= 0.60`（扫描图 + 隐藏 OCR 层） | **情况 2（伪文本层）**：允许临时浏览与试探性划词，温和提示“检测到旧版内置隐藏 OCR 层，可能存在错字或框位漂移”，引导高精度重新 OCR |
| `digital_garbled` | 有可见文本层，但 `garbageRatio >= 0.03` 或严重编码碎裂 | **情况 2（乱码）**：禁用脏文本入库检索，原版可浏览，提示通过 OCR 重建干净正文与重排 |
| `scanned_image` | `validChars < 40` 占主流且具备整页扫描图特征（排除画册/PPT） | **情况 2（纯扫描）**：原版立即可翻阅，清晰展示页数与 Credits 预估，一键启动 OCR + 重排 |
| `slide_landscape` | 多数页 `w/h >= 1.25` 且符合 PPT/Keynote 特征（非双页拼扫） | **情况 4**：自动切入**单页展示模式（`single_sheet`）**，保留文本层划词与索引，不弹 OCR 引导 |
| `image_heavy` | 高图文面积比、极低连续正文（漫画/画册/摄影集/绘本/图纸） | **情况 4**：低透墨全出血画册渲染（漫画自动提示可切右开本 RTL），不弹 OCR 引导，保留手动触发入口 |
| `encrypted` | 存在无法无密码打开的 User Password | 弹窗请用户输入打开密码在前端内存解密浏览；不存储明文密码 |

---

## 4. 统一数据模型与存储架构

### 4.1 D1 数据库迁移（`worker/migrations/0011_pdf_support.sql`）

```sql
-- 1. 扩展 books 表支持多格式、PDF 全场景画像与衍生文档
ALTER TABLE books ADD COLUMN format TEXT NOT NULL DEFAULT 'epub' CHECK (format IN ('epub', 'pdf'));
ALTER TABLE books ADD COLUMN page_count INTEGER;
ALTER TABLE books ADD COLUMN pdf_profile TEXT CHECK (
  pdf_profile IN (
    'digital_good', 'digital_garbled', 'scanned_image',
    'scanned_with_ocr_layer', 'hybrid', 'slide_landscape', 'image_heavy', 'encrypted'
  )
);
-- 紧凑 JSON：记录页级画像与版式探测结果，如 { writingMode, readingDirection, spreadScanned,
-- tallStripPages, missingTextPages, hasPageLabels, ownerRestricted }
ALTER TABLE books ADD COLUMN pdf_meta TEXT;
ALTER TABLE books ADD COLUMN text_doc_key TEXT;
ALTER TABLE books ADD COLUMN ocr_doc_key TEXT;
ALTER TABLE books ADD COLUMN default_view TEXT NOT NULL DEFAULT 'reflow' CHECK (default_view IN ('original', 'reflow'));

-- 2. 持久化 PDF OCR 异步任务表（支持全书与按页范围 Selective OCR）
CREATE TABLE pdf_ocr_jobs (
  book_id               TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id          TEXT NOT NULL UNIQUE,
  attempt_id            TEXT NOT NULL,
  provider              TEXT NOT NULL,
  model                 TEXT NOT NULL,
  scope                 TEXT NOT NULL DEFAULT 'all', -- 'all' | 'missing_only' | 'custom_ranges'
  target_pages_json     TEXT NOT NULL,               -- 确定性有序页码数组 (1-based) 或逻辑拆页清单
  status                TEXT NOT NULL CHECK (status IN ('running', 'ready', 'failed', 'canceled')),
  total_pages           INTEGER NOT NULL CHECK (total_pages > 0),
  total_batches         INTEGER NOT NULL CHECK (total_batches > 0),
  completed_batches     INTEGER NOT NULL DEFAULT 0,
  completed_pages       INTEGER NOT NULL DEFAULT 0,
  estimated_micro       INTEGER NOT NULL DEFAULT 0,
  charged_micro         INTEGER NOT NULL DEFAULT 0,
  batch_started_at      INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  error_code            TEXT
);
CREATE INDEX idx_pdf_ocr_jobs_user ON pdf_ocr_jobs(user_id, updated_at DESC);
```

### 4.2 R2 存储对象布局

所有 PDF 衍生文件集中在 `users/{userId}/books/{bookId}/` 前缀下，删书时按前缀彻底清理：

```text
users/{userId}/books/{bookId}.pdf                          # 原始 PDF (application/pdf)
users/{userId}/books/{bookId}.pdf.cover                    # 封面缩略图 (<=128KB, jpeg/webp)
users/{userId}/books/{bookId}/doc/text-layer.v1.json       # 情况 1 & 1.5 文本层 + 结构化重排候选
users/{userId}/books/{bookId}/doc/ocr.v1.json              # 情况 2 & 3 OCR 组装/合并后的 Canonical 文档
users/{userId}/books/{bookId}/doc/assets/{imgId}.webp      # OCR 裁切提取的插图/图表
users/{userId}/books/{bookId}/ocr/{operationId}/b-{i}.json # OCR 分批中间产物（断点续跑不重付）
```

### 4.3 逻辑页映射协议：`LogicalPageSpec`（`shared/pdfLayout.ts`）

这是统一解决 **双页拼扫拆分、超长页切片、印刷页码（Page Labels）与右开本（RTL）** 的核心抽象层：

```ts
export interface LogicalPageSpec {
  /** 逻辑阅读序号 (0-based)，对应 3D 书页顺序 */
  logicalIndex: number
  /** 物理 PDF 页码 (1-based) */
  pdfPage: number
  /** 在物理 PDF 页中的归一化裁切区域 [x0, y0, x1, y1] ∈ [0,1] */
  crop: [number, number, number, number]
  kind: 'full' | 'split_left' | 'split_right' | 'strip_slice'
  /** 来自 pdf.getPageLabels() 的印刷页码，如 "iv"、"12"、"A-3" */
  printedLabel?: string
}
```

- **普通单页 PDF**：`crop = [0, 0, 1, 1]`，1 物理页 → 1 逻辑页。
- **双页拼扫 PDF（`spread_ltr` / `spread_rtl`）**：1 物理横页 → 2 逻辑页（`[0, 0, 0.5, 1]` 与 `[0.5, 0, 1, 1]`；若为古籍右开本 `spread_rtl`，先推右半页再推左半页！）。可自动跳过封面/封底单页（若首页宽高比接近单页则不拆首页）。
- **一镜到底超长页（`h/w > 3.0`）**：按目标页宽高比自动纵向切片为多张 `strip_slice`（保留 2% 边缘过渡避免切腰文字），彻底杜绝细长条缩略图。
- **一致性保障**：原版纹理渲染（视口偏移裁切）、透明文本层（按 `crop` 过滤并平移文本坐标）、页码跳转、OCR 预处理全链路共享同一份 `LogicalPageSpec[]`。

### 4.4 Canonical 结构化文档协议（`shared/canonicalDoc.ts` — `ir-doc.v1.json`）

```ts
export interface CanonicalDocV1 {
  schemaVersion: 1
  source: 'pdf_text' | 'pdf_ocr' | 'pdf_hybrid'
  meta: {
    title: string | null
    author: string | null
    language: string | null
    pageCount: number
    writingMode?: 'horizontal' | 'vertical_rl'
    readingDirection?: 'ltr' | 'rtl'
  }
  toc: Array<{
    title: string
    href: string
    chapter: number
    block?: number
    level: number
    sourcePage?: number
    printedLabel?: string
  }>
  chapters: Array<{
    index: number
    href: string
    title: string
    sourcePageRange?: [number, number]
    blocks: CanonicalBlock[]
  }>
}

export interface CanonicalBlock {
  kind: 'p' | 'h1' | 'h2' | 'h3' | 'quote' | 'li' | 'pre' | 'img' | 'hr' | 'table' | 'math'
  text: string
  runs?: Array<{
    text: string
    bold?: boolean
    italic?: boolean
    sup?: boolean
    mono?: boolean
    footnoteId?: string
  }>
  align?: 'left' | 'center' | 'right' | 'justify'
  marker?: string
  img?: { assetId: string; alt: string; width?: number; height?: number }
  table?: { headers: string[]; rows: string[][] }
  math?: { latex: string; display: boolean }
  footnoteDef?: { id: string; text: string }
  /** 双向溯源：指向物理 PDF 页码与归一化坐标 */
  sourcePage?: number
  sourceBbox?: [number, number, number, number]
  /** 标记本块来自原生文本层还是 OCR，供混合型 PDF 透明溯源 */
  origin?: 'text_layer' | 'ocr'
}
```

### 4.5 `BookMeta` 与 `Annotation` 兼容性设计

- [BookMeta](../web/src/book/types.ts#L67-L83) 增量字段：`format?`, `pageCount?`, `pdfProfile?`, `pdfMeta?`, `hasOcrDoc?`, `ocrStatus?`, `ocrPercent?`, `defaultView?`。
- [Annotation](../web/src/book/annotations.ts#L110-L122) 沿用后端 [marks.ts](../worker/src/routes/marks.ts#L19-L22) 的开放 `anchor` JSON：保留 `{ chapter, start, end, quote }` 以保证云同步与 `ReaderAgent` `get_reading_notes` 全兼容，附加 `{ mode?: 'original' | 'reflow', pdfPage?: number, cropKind?: LogicalPageSpec['kind'] }` 避免不同视图与拆页模式下锚点混淆。

---

## 5. 情况 1 与情况 4：原版保真 3D 渲染与全场景交互（前端）

### 5.1 `pdfjs-dist` 懒加载、流式 Range 与安全加固

- 动态按需 `import('pdfjs-dist')`；将 `pdf.worker.min.mjs`、`cmaps/`、`standard_fonts/` 静态打包到 `web/public/pdfjs/` 并加入 Service Worker 缓存，彻底离线可用。
- **流式 HTTP Range 加载**：对云端 PDF，向 `pdf.js` 传入自定义 `PDFDataRangeTransport` 对接已支持 `Range` 头的 `GET /api/books/:id/file`（[books.ts](../worker/src/routes/books.ts#L225-L245)），设置 `disableAutoFetch: true`，实现几十 MB 的线性化 PDF 秒开首屏、按翻页按需拉取分块。
- **强制安全参数**：`isEvalSupported: false`、禁用内置 JavaScript 脚本执行、外部链接二次确认。
- **加密 PDF 处理**：
  - 捕获 `PasswordException` 后弹出 `PdfPasswordDialog` 在前端内存临时解锁（不向 D1/localStorage 写入密码）；
  - 无打开密码的 Owner-Password PDF 正常展示原版阅读，按权限标志审慎控制文本复制/导出策略。

### 5.2 3D 书本几何适配：纵横比、单页展演与右开本（RTL）

1. **动态纵横比**：基于 `LogicalPageSpec[]` 的中位数纵横比计算 `pageHeight = clamp(BOOK.W / aspect, 4.6, 10.6)`，传入 [BookModel](../web/src/engine/book.ts#L50-L59) 已支持的 `pageHeight` 参数，并更新 [ReaderScene](../web/src/engine/scene.ts#L393-L398) 的 `computeFit`、`focusPage`、`freeZ`。混合方向页保持书本外框稳定，单页居中 `contain` 留白并同步变换文本层坐标。
2. **三种装订/展示模式（`spreadParity`）**：
   - `cover_right`（默认书籍模式）：封面落于右页，正文 2–3 对开。
   - `paired`（首页成对模式）：适合无封面学术论文/双栏报告直接 1–2 并排。
   - `single_sheet`（桌面单页展示模式）：面向 `slide_landscape`（16:9 / 4:3 PPT）或超宽图纸，在书桌上居中呈现单幅平摊纸页，避免 32:9 超宽畸变。
3. **右开本（RTL：`readingDirection === 'rtl'`）的零物理重写设计**：
   - 核查 [BookModel](../web/src/engine/book.ts#L255-L310) 架构后，发现完全**无需重写 900 行 `LeafSim` / `GutterFold` 物理模拟**：
   - 设书本共有 `N` 张叶（`2N` 面），在 `rtl = true` 时：
     - 纹理槽位镜像：`logicalPage = 2 * N - 1 - physicalPage`；
     - 翻页进度镜像：`physicalTurned = N - logicalTurned`；
     - 翻页操作反转：“下一页”（`ArrowLeft` / 向右翻动左页）映射为物理 `turn(-1)`（从左叠翻向右叠），“上一页”（`ArrowRight`）映射为物理 `turn(+1)`；
     - 打开第 1 页（`logicalTurned = 0`）时，未读纸叠自然位于**左侧**，第 1 页朝上在左侧；翻过一叶后，第 2 页在**右侧**、第 3 页在**左侧**（完全符合真实古籍/台版/日版右开本阅读顺序！）；
     - 封面合拢态仅需将封面纹理切至右板（`backBoard`）并镜像开合方向。
4. **纸张着色器与扫描件增强（[paperMaterial.ts](../web/src/engine/paperMaterial.ts#L173-L190)）**：
   - `uShowThrough` 按文档画像自适应：文字数字书 `0.10`、扫描书 `0.05`、全出血画册/漫画 `0.02`。
   - 原版阅读提供可选的**「扫描底色提亮 / 去灰增强（`scanEnhance: 'clean_paper'`）」**：对发灰发黄影印页在 Canvas 后处理阶段执行轻量白点拉伸与对比度曲线，让暗沉扫描图在温暖纸张底纹上呈现清晰黑字白底观感。

### 5.3 `PageTextureProvider`、`PdfPageTextures` 与 Zoom LOD

- 抽象 `PageTextureProvider` 接口，分别由 `ReflowPageTextures`（现有 `PageTextures`）与 `PdfPageTextures` 实现。
- `PdfPageTextures` 支持：
  - 按 `LogicalPageSpec.crop` 偏移裁剪视口渲染，避免渲染不可见半页浪费像素；
  - 翻页取消离焦 `renderTask.cancel()`，LRU 显存上限桌面 `16` 页 / 移动 `10` 页；
  - **动态缩放清晰度（Zoom LOD）**：常规浏览长边上限 `1920px`；桌面放大超过 `1.75×`（或巨幅图纸放大至 `3×–5×`）且镜头静止 `250ms` 后，仅对当前可见页升级高清重绘（上限 `3072px` 或分块视口贴图）；
  - 复用从 [pageRender.ts](../web/src/book/pageRender.ts#L277-L398) 抽离的 `paintPageOverlays` 在原版页上叠加手绘高亮、波浪下划线、句读、阅读地图水洗与外侧页边笔记徽标。

### 5.4 多栏 + 竖排透明文本层、页码标签与内部超链接

在 `web/src/book/pdf/textNormalize.ts` 中将 `pdfPage.getTextContent()` 按需（仅当前可见页或跳转目标页）规范化为 `Page`：

1. **按 `crop` 过滤与坐标归零**：只保留落入当前逻辑页裁切区域内的文本项。
2. **双模阅读顺序排序**：
   - **横排多栏（`horizontal`）**：基于轻量 Recursive XY-Cut 检测栏沟，确保双栏/三栏论文按栏自上而下连续选词，不横穿栏缝。
   - **竖排直行（`vertical_rl`）**：按 X 坐标聚类为竖列并**从右向左**排序，每列内按 Y 坐标**自上而下**排序；高亮/下划线自动切换为沿竖列绘制的纵向水洗与右侧/左侧竖线；句读朱笔斜杠贴合单字右下角。
3. **像素级字宽对齐（`Word.fixedWidth`）**：保留 PDF 精确投影盒宽 `w.w`，在 [TextLayer](../web/src/engine/textLayer.ts#L164) 中以 CSS `scaleX` 对齐字形，在 `wordPrefixWidth` 中按比例插值子词截断位置。
4. **PDF 逻辑页码（`Page Labels`）**：读取 `pdf.getPageLabels()` 存入 `LogicalPageSpec.printedLabel`，底栏页码与页码跳转框同时支持印刷页码（如 `xii`、`50`）与物理页码。
5. **PDF 内部链接与交叉引用跳转**：解析 `pdfPage.getAnnotations()` 的 `Link` 项：
   - 内部目标（目录项、论文参考文献 `[12]`、图表引用）在 `TextLayer` 中渲染可点击热区，点击触发平滑 3D 翻页，并在工具栏保留“返回跳转前页”栈；
   - 外部 URL 悬浮展示域名并二次确认。
   - Phase 3 可选读取原 PDF 中已有高亮批注（Zotero / Preview / GoodNotes 写入的 `Highlight` / `Underline` / `Text` Annotation）并支持一键导入 Infinite Reader。

### 5.5 固定版面笔记交互 & 移动端缩放手势

- **原版页笔记**：外侧页边绘制低调纸墨徽标（防碰撞微调），点击弹出复用现有 [LiveNoteEditor](../web/src/ui/LiveNoteEditor.tsx) 的浮动纸面卡片（完整支持 Milkdown、标签、`#passage` 跨书引用与云同步）；切入重排模式后无缝回归行内流式笔记。
- **移动端（Phone / iPad mini）原版 PDF 手势**：扩展 [PhoneGestures](../web/src/engine/phoneGestures.ts) 支持双指捏合缩放（1×–4×）、放大态单指平移与**双击智能贴合正文栏宽**（自动裁除页面四周白边）；1× 态保持单指 3D 翻页。

---

## 6. 后端导入、情况 1 安全索引与情况 1.5 免 OCR 重排

### 6.1 上传与封面接口（[worker/src/routes/books.ts](../worker/src/routes/books.ts)）

- 头部前 1024 字节嗅探：`PK\x03\x04` → `epub`，`%PDF-` → `pdf`；其余返回 `415`。
- R2 按格式落盘 `users/{userId}/books/{id}.pdf`，`GET /api/books/:id/file` 返回对应 `Content-Type` 并保持 `HTTP Range` 206 响应。
- 新增 `PUT /api/books/:id/cover`（仅限 PDF 尚无封面时写入，校验 JPEG/WebP 魔数与体积 $\le 128\text{ KB}$），由前端导入时用 `pdf.js` 渲染首张逻辑页生成缩略图上传。

### 6.2 R2 Range 驱动的无 OOM 文本层提取 + 情况 1.5 免 OCR 结构重建

为避开 Cloudflare Workers 128 MB 内存红线：

1. **`R2PdfRangeTransport`**：底层 `pdfjs-serverless` / `unpdf` 通过 64 KB R2 Range 分块按需拉取 PDF XRef、Outline、Page Labels 与页面文本流，**绝不解码任何嵌入图片 XObject**；CMap 静态托管在自有资产/R2，不访问外部 CDN。
2. **Queue 分批解析（每批 50 页）**：
   - `parse_pdf_init`：读取元数据、页数、目录、Page Labels 与样本页探针，判定 `pdfProfile` 与 `pdfMeta`（含 `writingMode`、`readingDirection`、`spreadScanned`、`missingTextPages`）：
     - 若为 `scanned_image`、`digital_garbled`、`scanned_with_ocr_layer` 或 `encrypted`：直接落库画像与 `status = 'ready'`（`chunk_count = 0`），不污染 Vectorize，不报错；
     - 若为 `digital_good`、`hybrid`、`slide_landscape`、`image_heavy`：仅对有效文本页投递 `parse_pdf_batch`（每批 50 页）。
   - `parse_pdf_finalize`：汇总并运行**情况 1.5 免 OCR 结构化器（`shared/pdfReflow.ts`）**：
     - 统计正文字号中位数，按字号放大倍率（$\ge 1.18\times$）与加粗/独占行特征识别 `h1/h2/h3`；
     - 跨页重复坐标统计自动剔除页眉/页脚/页码；
     - 按行距与句末标点合并换行与跨页断段（含英文连字符复原）；
     - 结合 PDF Outline 切分逻辑章节并输出 `text-layer.v1.json` 存 R2；
     - 写入 D1 `chunks` 并复用现有 `embed` 队列完成 `VECTORIZE` + `SHELF_VECTORIZE` 索引。
3. **情况 1.5 免 OCR 重排即刻可用**：凡产出 `text-layer.v1.json` 的数字原生 PDF，用户无需花 1 Credit 即可在工具栏切入「重排视图」（适合手机端阅读、换字体、写行内笔记）；若遇到含复杂公式/多栏表格且启发式效果不够完美时，仍可选择升级付费「AI 精排（走 OCR 文档解析引擎）」。

### 6.3 后端统一内容加载层：`worker/src/pipeline/source.ts`

收口当前散落在 4 处的 `parseEpub` 调用，统一由 `loadBookContent(env, book)` 提供章节与目录：
- **EPUB**：走现有 `parseEpub`（零回归）。
- **PDF**：优先读 `book.ocr_doc_key`，其次 `book.text_doc_key`（轻量化 `CanonicalDocV1`）。
- 一次性自动赋能：[mindmap/source.ts](../worker/src/mindmap/source.ts)、[slides/source.ts](../worker/src/slides/source.ts)、[booklist/jobs.ts](../worker/src/booklist/jobs.ts)、[agent/tools.ts](../worker/src/agent/tools.ts)（`get_book_outline`、`read_book_passage`、`search_shelf`）与 [pipeline/bibliography.ts](../worker/src/pipeline/bibliography.ts)（版权页证据提取）。

---

## 7. 情况 2 与情况 3：OCR 预处理、定向识别、结构重组与计费

### 7.1 `OcrProvider` 抽象与选型策略

在 `worker/src/ocr/provider.ts` 定义统一接口 `OcrProvider`（支持全书范围与指定页码列表 `pages: number[]`），屏蔽供应商差异：

| 供应商 / 方案 | 核心优势 | 参考单价 | 角色定位 |
| --- | --- | --- | --- |
| **Mistral OCR** (`mistral-ocr-latest` 4.1 / OCR 3) | 单一 REST `/v1/ocr`；支持短时签名 URL + `pages` 切片（Worker 零内存搬运）；输出 Markdown + 段落级 Bbox + 裁切插图 + 表格/LaTeX | OCR 3：$2.00/千页；OCR 4.1：$4.00/千页（Batch 半价） | **Phase 2 首发默认 Provider** |
| **MinerU**（开源 `mineru-kit` 自托管 / 云 API） | 中文学术多栏、古籍竖排、复杂公式与版面树 `content_list.json` 精度顶尖 | 自托管零 API 费（仅 GPU 算力）；云端按量 | **Phase 3 重度中文/古籍/降本 Provider** |
| **阿里云文档智能 / 百度 PaddleOCR-VL** | 中文古籍竖排、财报、手写体与去水印表现极强 | 资源包约 ￥0.032~￥0.044/页 | **国内合规/古籍强化备选 Provider** |

### 7.2 异步批处理状态机（支持全书 + 混合页定向 OCR + 拼扫预处理）

```mermaid
sequenceDiagram
    participant U as 用户前端
    participant W as Worker API
    participant D1 as Cloudflare D1
    participant Q as INDEX_QUEUE
    participant R2 as Cloudflare R2
    participant OCR as OcrProvider API

    U->>W: GET /api/books/:id/ocr/estimate?scope=all|missing_only|ranges
    W-->>U: { targetPages, pageCount, estimatedCredits, balanceCredits, affordable, hint }
    U->>W: POST /api/books/:id/ocr { scope, ranges?, splitSpread? }
    W->>D1: 校验余额 & 创建 pdf_ocr_jobs (记录确定性 target_pages_json)
    W->>Q: send { type: 'pdf_ocr', bookId, operationId, attemptId, batch: 0 }
    W-->>U: 202 Accepted

    loop 每批 16 页
        Q->>W: handlePdfOcrMessage(batch)
        W->>D1: 原子抢占 batch_started_at IS NULL & 余额校验
        W->>R2: 签发 5 分钟单书只读 URL (若为双页拼扫则按需切分逻辑页)
        W->>OCR: 调用 OcrProvider 处理本批页码
        OCR-->>W: pages[], extractedImages[], billedPages
        W->>D1: 记入 ai_usage(feature='pdf_ocr') 并 FEFO 扣除本批 Credits
        W->>R2: 写入 ocr/{opId}/b-{batch}.json 与 assets/*.webp
        W->>D1: completed_batches++, completed_pages += n, batch_started_at = NULL
        W->>Q: 投递下一批或 finalize
    end

    Q->>W: finalize: 组装 ocr.v1.json (混合模式保留已有干净数字页 + 注入新 OCR 页)
    W->>R2: 写入 doc/ocr.v1.json
    W->>D1: 更新 books.ocr_doc_key, default_view='reflow', 重建 chunks
    W->>Q: 触发 BGE-M3 embedding 刷新单书与全书架 Vectorize
    W->>D1: pdf_ocr_jobs.status = 'ready'
```

**关键健壮性保障**：
- **双页拼扫送检前拆分**：若 `pdfMeta.spreadScanned === true`（或用户勾选双页拆分），在送入 OCR 前按中缝将物理横页裁成独立的左/右逻辑单页 PDF 批次再识别，根除跨页两栏混读。
- **混合型 PDF（情况 3）按页定向合并**：`scope = 'missing_only'` 时仅对 `missingTextPages` 扣费识别；`finalize` 阶段将原 `text-layer.v1.json` 中已有的干净数字页与新 OCR 页按物理页序无缝合并，产出 `source: 'pdf_hybrid'` 的 `ocr.v1.json`。
- **绝不重复扣费 & 删书竞态防护**：完全复用 [booklist/jobs.ts](../worker/src/booklist/jobs.ts) 的 R2 幂等检查 + D1 租约锁 + `books.status != 'deleting'` 删书围栏；支持 `POST /api/books/:id/ocr/cancel` 中途停止及充值后续跑。

### 7.3 OCR 后处理与文学级重排组装（`worker/src/ocr/assemble.ts`）

1. **页眉 / 页脚 / 页码 / 重复水印剔除**：结合 Provider 元素类型标签 + 跨页位置/文本重复率统计，彻底清除运行眉题、页码与“某某图书馆/试读”水印文字。
2. **跨页断段缝合**：识别页尾无句末标点或连字符断词的段落，与下一页首段合并，同时保留起始 `sourcePage` 溯源。
3. **竖排与繁简体保真**：竖排古籍/台版书经 OCR 后还原正确阅读顺序并支持按现代流式横排排版，**严格保留原文繁简体字符不做静默转换**（如需对照原竖排影印，一键切回原版模式即可）。
4. **章节与目录重建**：优先锚定原 PDF Outline，其次由 OCR `heading` 结合 [shared/chapters.ts](../shared/chapters.ts) 与 [shared/tocHierarchy.ts](../shared/tocHierarchy.ts) 生成嵌套目录。
5. **脚注、插图、表格与数学公式**：
   - 脚注映射为 [TextRun.footnote](../web/src/book/types.ts#L6-L16) 弹窗；
   - 裁切插图落 R2 `doc/assets/*.webp`，自动支持点击放大与 **3D 地图识别（Atlas）**；
   - 表格泛化现有 [pageRender.ts](../web/src/book/pageRender.ts#L434-L445) 的网格线绘制逻辑；
   - 数学公式利用已内置的 `katex` 离线渲染为高清块级/行内图形或可读回退文本，并支持一键对照原版公式。

### 7.4 Credits 计费标准（对接 [shared/billing.ts](../shared/billing.ts)）

按 `$1.00 = 3,000 Credits` 确定性峰价计费，在 `BillableFeature` 新增 `'pdf_ocr'`，在 [costPricing.ts](../worker/src/lib/costPricing.ts) 按 `raw_usage.ocr_billed_pages × provider_peak_usd_per_page` 精确结算：

| 档位 / 场景 | 折合 Credits / 页 | 12 页混合补扫页 | 20 页论文 | 300 页全扫描书 |
| --- | --- | --- | --- | --- |
| Mistral OCR 3 标准 / OCR 4.1 Batch | **6 Credits / 页** | 72 Credits | 120 Credits | 1,800 Credits |
| Mistral OCR 4.1 即时标准 | **12 Credits / 页** | 144 Credits | 240 Credits | 3,600 Credits |

---

## 8. 双模式互通、离线 PWA 与安全隐私

### 8.1 原版视图 ↔ 重排视图无缝联动

- 工具栏提供 `[ 原版 | 重排 ]` 切换胶囊（EPUB 不显示）；同时按需展示 PDF 专属快捷项：双页拆页、左开/右开翻页方向、首页成对/单页展示、扫描底色提亮。
- 切换视图时依据 `block.sourcePage` 与 `LogicalPageSpec.pdfPage` 自动定位到对应页/段落。
- 跨视图标注策略：各模式在页内精准高亮本模式锚点；在“笔记/标签汇总”与 `ReaderAgent` `get_reading_notes` 中统一聚合展示全书所有笔记；Phase 3 增加基于 `sourcePage + quote` 的跨模式模糊高亮桥接。

### 8.2 离线 PWA 与本地模式

- **本地模式（未登录 / `VITE_BACKEND=local`）**：100% 支持原版 3D 阅读、双页拼扫拆页、竖排/右开本、加密 PDF 解锁、数字原生文本层划词与**情况 1.5 免 OCR 本地重排**；云端高精度 OCR 明确提示需登录使用。
- **云端书籍离线缓存**：扩展 [offlineCache.ts](../web/src/storage/offlineCache.ts) 缓存 `.pdf`、衍生 `text-layer.v1.json` / `ocr.v1.json`、OCR 插图、批注与字体，配合 Service Worker 缓存 `/pdfjs/*`，断网完整可用。

### 8.3 安全与隐私红线

- 严禁在 Worker 日志中打印 PDF 正文、OCR 内容、文件名中的隐私信息或解密密码。
- 所有提取文本与 OCR Markdown 严禁通过 `innerHTML` 注入 DOM，一律经结构化 parser 渲染。
- 单文件体积 Phase 1 沿用 `50 MB`（并设 `maxPages = 1500` 防护炸弹 PDF）；Phase 3 升级前端直传 R2 Multipart 以支持 `100–500 MB` 超大扫描画册/古籍丛书。

---

## 9. 代码改动全景图

| 目录 | 新增核心文件 | 关键修改文件 |
| --- | --- | --- |
| **`shared/`** | `shared/pdfProfile.ts`（全场景画像 + 伪文本层/拼扫/竖排/混合页检测）<br>`shared/pdfLayout.ts`（`LogicalPageSpec` 拆页/切片/RTL 映射）<br>`shared/canonicalDoc.ts`（`CanonicalDocV1` 协议）<br>`shared/pdfReflow.ts`（情况 1.5 免 OCR 结构化重排） | `shared/billing.ts`（新增 `pdf_ocr`）<br>`shared/messages.json`（中英文文案） |
| **`web/src/book/`** | `web/src/book/pdf/client.ts`（懒加载 `pdfjs-dist`、Range 传输、密码解锁）<br>`web/src/book/pdf/textNormalize.ts`（多栏 XY-Cut + 竖排直行 + `Page Labels` + 内部链接）<br>`web/src/book/pdf/cover.ts`（首页缩略图）<br>`web/src/book/canonical.ts`（`CanonicalDocV1` → `ParsedBook`） | `web/src/book/types.ts`、`loader.ts`、`layout.ts`、`pageRender.ts` |
| **`web/src/engine/`** | `web/src/engine/pdfTextures.ts`（`PdfPageTextures` + 裁剪渲染 + Zoom LOD + 扫描去灰） | `web/src/engine/book.ts`（`rtl` 镜像 + `single_sheet` 桌面展示）<br>`web/src/engine/pageTextures.ts`、`scene.ts`、`textLayer.ts`、`paperMaterial.ts`、`phoneGestures.ts` |
| **`web/src/ui/` & `storage/`** | `web/src/ui/PdfOcrDialog.tsx`（全书/缺字页/范围预估与进度弹窗）<br>`web/src/ui/PdfPasswordDialog.tsx`（加密 PDF 解锁弹窗）<br>`web/src/ui/PdfControls.tsx`（原版/重排切换、拆页、RTL、底色提亮） | `ShelfControls.tsx`、`Drawers.tsx`、`Overlays.tsx`、`Toolbar.tsx`、`Popovers.tsx`、`BookInfoDialog.tsx`、`Landing.tsx`、`useReader.ts`、`apiAdapter.ts`、`indexedDb.ts`、`offlineCache.ts` |
| **`worker/src/`** | `worker/migrations/0011_pdf_support.sql`<br>`worker/src/pipeline/pdf.ts`（`R2PdfRangeTransport` + 分批提取 + 探针）<br>`worker/src/pipeline/source.ts`（统一 `loadBookContent`）<br>`worker/src/ocr/provider.ts`、`mistral.ts`、`mineru.ts`、`jobs.ts`、`assemble.ts`<br>`worker/src/routes/ocr.ts` | `worker/src/routes/books.ts`、`pipeline/index.ts`、`mindmap/source.ts`、`slides/source.ts`、`booklist/jobs.ts`、`agent/tools.ts`、`lib/costPricing.ts`、`index.ts` |

---

## 10. 分期实施路线图与验收标准

### Phase 1：全形态导入、自动分类、原版 3D 引擎与数字原生索引（覆盖情况 1 + 情况 4 基础）

1. **基础协议与迁移**：D1 `0011_pdf_support.sql`、`shared/pdfProfile.ts`（含伪文本层 `Tr=3` / 拼扫 / 竖排 / 混合页 / PPT / 超长页检测）、`shared/pdfLayout.ts`（`LogicalPageSpec`）、`shared/canonicalDoc.ts`。
2. **全链路上传与流式加载**：支持 `.pdf` 上传/拖拽/本地导入、`PUT /api/books/:id/cover`、`PDFDataRangeTransport` 流式按需加载、加密 PDF 密码解锁弹窗。
3. **3D 原版渲染引擎**：`pdfjs-dist` 懒加载与本地 `cmaps`、`PdfPageTextures`（含裁剪渲染、Zoom LOD、扫描件去灰提亮）、`BookModel` 动态纵横比 + `single_sheet` 幻灯片展示 + **`rtl` 右开本翻页** + **双页拼扫虚拟拆页 / 超长页切片**。
4. **文本层与标注**：多栏 XY-Cut 与竖排直行文本层对齐、`Page Labels` 逻辑页码、PDF 内部跳转链接、复用 `paintPageOverlays`（高亮/下划线/句读/地点水洗）、外侧页边笔记徽标 + 浮动 `LiveNoteEditor`、移动端双指缩放与双击栏宽。
5. **后端无 OOM 索引与 AI 统一收口**：`R2PdfRangeTransport` + Queue 分批提取 `text-layer.v1.json` + `loadBookContent` 统一打通 RAG / AI 伴读 / 跨书搜索 / 思维导图 / 幻灯片 / 书单 / 书目信息。
6. **PWA 离线缓存与测试**：离线缓存 `.pdf` 与 `/pdfjs/*`，覆盖中文横排、英文双栏、竖排右开本、双页拼扫、伪文本层、纯扫描、PPT、超长页、加密 PDF 的自动化测试。

### Phase 2：情况 1.5 免 OCR 重排 + 情况 2 & 3 云端 OCR 预处理、定向识别与重排闭环

1. **情况 1.5 免 OCR 文本层重排**：落地 `shared/pdfReflow.ts` 与前端 `CanonicalDocV1 → ParsedBook` 适配器，让数字原生 PDF 免费支持 `[ 原版 | 重排 ]` 切换与 `sourcePage` 联动。
2. **云端 OCR 管线与计费**：落地 `OcrProvider` + 首发 `MistralOcrProvider`（短时签名 URL + `pages` 切片 + 双页拼扫预处理）、`pdf_ocr_jobs` 状态机、估价/启动/取消/续跑 API、`costPricing.ts` / `billing.ts` `pdf_ocr` 扣费。
3. **混合型 PDF 定向 OCR（情况 3）**：支持 `scope = 'missing_only'` 与自定义页码范围，合并保留数字原生页与新 OCR 页。
4. **后处理与重排呈现**：`worker/src/ocr/assemble.ts`（去页眉页脚/水印、跨页缝合、目录/脚注/插图重建）、前端 `PdfOcrDialog`、表格与 KaTeX 数学公式重排渲染、离线缓存同步缓存 `ocr.v1.json` 与插图。

### Phase 3：深度中文/古籍增强与生态打磨

1. **第二 OCR 引擎与智能路由**：接入 `MinerUProvider`（支持自托管 GPU 或云端 API）及可选国内文档解析引擎（阿里云/PaddleOCR-VL），对中文古籍竖排与重度学术公式做定向路由。
2. **超大文件与批处理降本**：前端 R2 Multipart 直传突破 50 MB 上限（支持 200–500 MB 扫描画册/丛书）；200 页以上大书提供 Batch API 50% 省 Credits 后台慢速通道。
3. **原生批注导入与跨视图标注桥接**：支持读取/一键导入 Zotero、macOS Preview、GoodNotes 写入的 PDF 原生高亮；基于 `sourcePage + quote` 实现原版与重排模式之间的高亮双向映射。
