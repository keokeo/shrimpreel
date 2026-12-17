// 测试用的工具套装站 registry：一个首页工具、两个 hub、若干上线 / 草稿 / 下线工具和内容页。
// 是一个“不用 AI”的格式转换站，用来覆盖红线词（AI 能力宣称）的正反例。
import { defineContentPage, defineRegistry, defineTool, type ClaimGuard, type FaqItem, type ToolText } from '#/registry/index'

export const FIXTURE_CATEGORIES = ['image', 'pdf'] as const
export type FixtureCategory = (typeof FIXTURE_CATEGORIES)[number]

const faqs = (topic: string): FaqItem[] => [
  { q: `Is ${topic} free?`, a: `Yes, ${topic} is free and runs in your browser.` },
  { q: `Are my files uploaded when I use ${topic}?`, a: 'No. Files stay on your device; nothing is sent to a server.' },
  { q: `Does ${topic} use AI?`, a: 'No. It uses no AI, only standard image and PDF libraries.' },
]

const zh = (name: string, extra: Partial<ToolText> = {}): ToolText => ({
  name,
  title: `${name} – 工具箱`,
  tagline: `${name}，在浏览器里完成。`,
  description: `${name}：文件只在你的设备上处理，不上传服务器，也不用注册账号。打开页面选择文件，几秒钟就能拿到结果。完全免费，不限次数，适合日常办公和学习使用。`,
  answer: `${name}在浏览器本地完成，文件不会离开你的设备。`,
  faqs: [
    { q: '免费吗？', a: '免费，在浏览器里运行。' },
    { q: '文件会上传吗？', a: '不会，文件只留在你的设备上。' },
    { q: '用了 AI 吗？', a: '没有，只用标准的图片和 PDF 处理库。' },
  ],
  ...extra,
})

export const home = defineTool<FixtureCategory>({
  slug: '',
  home: true,
  kind: 'tool',
  name: 'Toolbox file converter',
  title: 'Free Online File Converter – Toolbox',
  tagline: 'Convert images and PDFs in your browser.',
  description: 'Convert, resize and merge images and PDFs right in your browser. Files never leave your device, there is no sign-up and every tool is free to use.',
  answer: 'Toolbox converts images and PDFs locally in your browser, so your files are never uploaded.',
  category: 'image',
  order: 0,
  keywords: ['file converter'],
  faqs: faqs('Toolbox'),
  status: 'live',
  updatedAt: '2026-12-01',
})

export const imageHub = defineTool<FixtureCategory>({
  slug: 'image-tools',
  kind: 'hub',
  name: 'Image tools',
  title: 'Free Image Tools – Toolbox',
  tagline: 'Convert and resize images.',
  description: 'Every Toolbox image tool on one page: convert PNG and JPG, resize photos and more. All tools run locally in your browser and never upload your files.',
  answer: 'These image tools convert and resize pictures locally in your browser.',
  category: 'image',
  hubCategories: ['image'],
  keywords: ['image tools'],
  faqs: [],
  status: 'live',
  updatedAt: '2026-12-01',
  translations: { zh: zh('图片工具', { faqs: [] }) },
})

export const pdfHub = defineTool<FixtureCategory>({
  slug: 'pdf-tools',
  kind: 'hub',
  name: 'PDF tools',
  title: 'Free PDF Tools – Toolbox',
  tagline: 'Merge and split PDFs.',
  description: 'Every Toolbox PDF tool on one page: merge several PDFs into one file and more. All tools run locally in your browser and never upload your documents.',
  answer: 'These PDF tools merge and split documents locally in your browser.',
  category: 'pdf',
  hubCategories: ['pdf'],
  keywords: ['pdf tools'],
  faqs: [],
  status: 'live',
  updatedAt: '2026-12-02',
  translations: { zh: zh('PDF 工具', { faqs: [] }) },
})

export const pngToJpg = defineTool<FixtureCategory>({
  slug: 'png-to-jpg',
  kind: 'tool',
  name: 'PNG to JPG converter',
  title: 'PNG to JPG Converter – Free & Private | Toolbox',
  tagline: 'Turn PNG images into smaller JPG files.',
  description: 'Convert PNG images to JPG in your browser. Pick a quality level, convert dozens of files at once and download them; nothing is uploaded to a server.',
  answer: 'Drop PNG files on the page, choose a quality level and download JPG copies; conversion happens on your device.',
  category: 'image',
  order: 1,
  keywords: ['png to jpg', 'convert png'],
  inputFormats: ['PNG'],
  outputFormats: ['JPG'],
  related: ['jpg-to-png', 'pdf-tools'],
  faqs: faqs('PNG to JPG'),
  status: 'live',
  addedAt: '2026-11-01',
  updatedAt: '2026-12-03',
  translations: { zh: zh('PNG 转 JPG') },
})

export const jpgToPng = defineTool<FixtureCategory>({
  slug: 'jpg-to-png',
  kind: 'tool',
  name: 'JPG to PNG converter',
  title: 'JPG to PNG Converter – Free & Private | Toolbox',
  tagline: 'Turn JPG photos into lossless PNG files.',
  description: 'Convert JPG photos to lossless PNG in your browser. Convert many files at once and download them as a ZIP; nothing is uploaded and no account is needed.',
  answer: 'Drop JPG files on the page and download lossless PNG copies; conversion happens on your device.',
  category: 'image',
  order: 2,
  keywords: ['jpg to png'],
  inputFormats: ['JPG'],
  outputFormats: ['PNG'],
  faqs: faqs('JPG to PNG'),
  status: 'live',
  updatedAt: '2026-12-04',
  translations: { zh: zh('JPG 转 PNG') },
})

export const imageResizer = defineTool<FixtureCategory>({
  slug: 'image-resizer',
  kind: 'tool',
  name: 'Image resizer',
  title: 'Resize Images Online – Free & Private | Toolbox',
  tagline: 'Resize photos to exact pixel sizes.',
  description: 'Resize JPG, PNG and WebP images to exact pixel dimensions or a percentage in your browser. Keep the aspect ratio and download the result immediately.',
  answer: 'Choose an image, enter a width and height or a percentage, and download the resized copy.',
  category: 'image',
  order: 3,
  keywords: ['image resizer', 'resize image'],
  inputFormats: ['JPG', 'PNG', 'WebP'],
  outputFormats: ['JPG', 'PNG', 'WebP'],
  limits: 'Up to 20 MB per image',
  faqs: faqs('the image resizer'),
  status: 'live',
  updatedAt: '2026-12-05',
  translations: { zh: zh('图片尺寸调整', { limits: '每张图片最大 20 MB' }) },
})

export const mergePdf = defineTool<FixtureCategory>({
  slug: 'merge-pdf',
  kind: 'tool',
  name: 'Merge PDF',
  title: 'Merge PDF Files Online – Free & Private | Toolbox',
  tagline: 'Combine several PDFs into one file.',
  description: 'Merge several PDF files into a single document in your browser. Drag pages into the order you want and download one PDF; your files are never uploaded.',
  answer: 'Add PDF files, drag them into order and download a single merged PDF built on your device.',
  category: 'pdf',
  keywords: ['merge pdf'],
  inputFormats: ['PDF'],
  outputFormats: ['PDF'],
  faqs: faqs('Merge PDF'),
  pricing: { price: '4.99', priceCurrency: 'EUR' },
  status: 'live',
  updatedAt: '2026-12-06',
  translations: { zh: zh('合并 PDF') },
})

export const splitPdf = defineTool<FixtureCategory>({
  slug: 'split-pdf',
  kind: 'tool',
  name: 'Split PDF',
  title: 'Split PDF – Toolbox',
  tagline: 'Split a PDF into pages.',
  description: 'Coming soon.',
  answer: 'Coming soon.',
  category: 'pdf',
  keywords: [],
  faqs: [],
  status: 'draft',
  updatedAt: '2026-12-06',
})

export const gifMaker = defineTool<FixtureCategory>({
  slug: 'gif-maker',
  kind: 'tool',
  name: 'GIF maker',
  title: 'GIF Maker – Toolbox',
  tagline: 'Retired.',
  description: 'This tool was retired.',
  answer: 'This tool was retired.',
  category: 'image',
  keywords: [],
  faqs: faqs('GIF maker'),
  status: 'deprecated',
  updatedAt: '2026-10-01',
})

export const pages = [
  defineContentPage({
    slug: 'about',
    title: 'About Toolbox',
    description: 'Who builds Toolbox, why every converter runs locally in your browser, and how the free image and PDF tools are funded without tracking or uploads.',
    related: ['png-vs-jpg'],
    status: 'live',
    updatedAt: '2026-11-20',
    kind: 'about',
  }),
  defineContentPage({
    slug: 'png-vs-jpg',
    title: 'PNG vs JPG: Which Format Should You Use? | Toolbox',
    description: 'PNG or JPG? A plain comparison of file size, quality, transparency and compatibility, with clear advice on which image format to choose for each job.',
    status: 'live',
    updatedAt: '2026-11-25',
    kind: 'guide',
  }),
  defineContentPage({ slug: 'privacy', title: 'Privacy Policy – Toolbox', description: 'Short.', status: 'live', updatedAt: '2026-11-01', kind: 'legal' }),
  defineContentPage({ slug: 'roadmap', title: 'Roadmap', description: 'Draft.', status: 'draft', updatedAt: '2026-11-01' }),
]

export const SUITE_TOOLS = [imageHub, pdfHub, pngToJpg, jpgToPng, imageResizer, mergePdf, splitPdf, gifMaker]

export const fixtureRegistry = defineRegistry<FixtureCategory>({
  categories: FIXTURE_CATEGORIES,
  navLinks: ['about'],
  tools: [home, ...SUITE_TOOLS],
  pages,
})

// 非 AI 站的红线：拦截 AI 能力宣称和未开售的付费方案。放行表述绑定在 /\bAI\b/ 这一条规则上，只放过它自己的命中：
// 否定说法（"uses no AI"）和 FAQ 问句（"Does … use AI?"）。[ \t] 不跨行；(?![- \t]?powered) 让 "no AI-powered …" 不被放行
export const NON_AI_GUARD: ClaimGuard = {
  forbiddenClaimPatterns: [
    /\bAI[- ]powered\b/i,
    /\bspeech recognition\b/i,
    {
      pattern: /\bAI\b/,
      allow: [/\b(?:uses no|no|without|not using)[ \t]+AI\b(?![- \t]?powered)/i, /\bDoes[ \t](?:(?!\bAI\b)[\w \t])+?[ \t]use[ \t]AI\?/i, /用了 AI 吗/],
    },
    'pro plan',
  ],
}
