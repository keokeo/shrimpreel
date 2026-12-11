// 结构化数据（JSON-LD）。全部由 site 配置与文案生成，上新词无需改这里。
// 注意：不要编造 aggregateRating / review，SoftwareApplication 没有评分时拿不到星级富结果，但实体信息仍会被理解。
import { defaultStyle, localePath, packageMakes, site, type Locale } from '#/config/site'
import { absoluteUrl, htmlLang } from './i18n'

const ORG_ID = absoluteUrl('/#organization')
const SITE_ID = absoluteUrl('/#website')

// 防止文案中的 "</script>" 提前闭合标签
export function jsonLdScript(data: unknown) {
  return { type: 'application/ld+json', children: JSON.stringify(data).replace(/</g, '\\u003c') }
}

function organization() {
  return {
    '@type': 'Organization',
    '@id': ORG_ID,
    name: site.brandName,
    url: absoluteUrl('/'),
    logo: absoluteUrl(site.logoImage ?? '/favicon.svg'),
    email: site.supportEmail,
    ...(site.seo.sameAs.length ? { sameAs: site.seo.sameAs } : {}),
  }
}

const publisherRef = { '@type': 'Organization', '@id': ORG_ID, name: site.brandName, url: absoluteUrl('/') }

function priceOf(cents: number) {
  return (cents / 100).toFixed(2)
}

// 首页：组织 + 网站 + 应用（全部积分包汇总成 AggregateOffer）+ 示例视频
export function homeJsonLd(locale: Locale, description: string, video: { name: string; description: string }) {
  const prices = site.packages.map((p) => p.priceCents)
  const sample = defaultStyle.examples.aiVersions[0]
  return {
    '@context': 'https://schema.org',
    '@graph': [
      organization(),
      { '@type': 'WebSite', '@id': SITE_ID, url: absoluteUrl('/'), name: site.brandName, inLanguage: htmlLang(locale), publisher: { '@id': ORG_ID } },
      {
        '@type': 'SoftwareApplication',
        name: site.brandName,
        url: absoluteUrl(localePath(locale, '/')),
        applicationCategory: 'MultimediaApplication',
        operatingSystem: 'Web',
        description,
        inLanguage: htmlLang(locale),
        publisher: { '@id': ORG_ID },
        offers: {
          '@type': 'AggregateOffer',
          priceCurrency: site.packages[0]!.currency,
          lowPrice: priceOf(Math.min(...prices)),
          highPrice: priceOf(Math.max(...prices)),
          offerCount: site.packages.length,
        },
      },
      ...(sample
        ? [
            {
              '@type': 'VideoObject',
              name: video.name,
              description: video.description,
              thumbnailUrl: absoluteUrl(sample.poster),
              contentUrl: absoluteUrl(sample.video),
              uploadDate: `${site.seo.publishedAt}T00:00:00+00:00`,
              inLanguage: htmlLang(locale),
            },
          ]
        : []),
    ],
  }
}

export function breadcrumbJsonLd(locale: Locale, homeName: string, items: Array<{ name: string; path: string }>) {
  const trail = [{ name: homeName, path: '/' }, ...items]
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: absoluteUrl(localePath(locale, item.path)),
    })),
  }
}

export function articleJsonLd(
  locale: Locale,
  path: string,
  text: { title: string; description: string },
  article: { publishedAt: string; updatedAt: string; cover?: string },
) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: text.title,
    description: text.description,
    inLanguage: htmlLang(locale),
    datePublished: article.publishedAt,
    dateModified: article.updatedAt,
    image: [absoluteUrl(article.cover ?? site.ogImage)],
    author: publisherRef,
    publisher: { ...publisherRef, logo: { '@type': 'ImageObject', url: absoluteUrl(site.logoImage ?? '/favicon.svg') } },
    mainEntityOfPage: absoluteUrl(localePath(locale, path)),
  }
}

type PricingSchemaCopy = {
  serviceName: string
  serviceType: string
  serviceDescription: string
  catalogName: string
  offerName: (name: string, credits: number) => string
  offerDescription: (credits: number, makes: string) => string
}

// 定价页：WebPage（带 inLanguage、isPartOf）→ mainEntity Service → hasOfferCatalog OfferCatalog → 每个积分包一个 Offer。
// 积分包是数字服务，不用 Product / InStock 等实体零售语义；Service、OfferCatalog、Offer 不放 inLanguage；
// Offer 省略 eligibleQuantity（积分数量写在 name/description 里，eligibleQuantity 表示“可购买件数”，填积分数会被误解）。
// scripts/seo-check.mjs 的 validatePricingJsonLd 核对这里的结构
export function pricingJsonLd(
  locale: Locale,
  page: { name: string; description: string },
  copy: { packages: Record<string, { name: string }>; schema: PricingSchemaCopy; makes: (items: { videos: number; seconds: number }[]) => string },
) {
  const pricingUrl = absoluteUrl(localePath(locale, '/pricing'))
  const ogImage = absoluteUrl(site.ogImage)
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${pricingUrl}#webpage`,
    url: pricingUrl,
    name: page.name,
    description: page.description,
    inLanguage: htmlLang(locale),
    isPartOf: { '@id': SITE_ID },
    primaryImageOfPage: { '@type': 'ImageObject', url: ogImage },
    mainEntity: {
      '@type': 'Service',
      name: copy.schema.serviceName,
      description: copy.schema.serviceDescription,
      url: pricingUrl,
      serviceType: copy.schema.serviceType,
      provider: publisherRef,
      hasOfferCatalog: {
        '@type': 'OfferCatalog',
        name: copy.schema.catalogName,
        itemListElement: site.packages.map((pack) => {
          const makes = packageMakes(pack.credits)
          return {
            '@type': 'Offer',
            name: copy.schema.offerName(copy.packages[pack.id]?.name ?? pack.id, pack.credits),
            description: copy.schema.offerDescription(pack.credits, makes.length ? copy.makes(makes) : ''),
            price: priceOf(pack.priceCents),
            priceCurrency: pack.currency,
            url: pricingUrl,
          }
        }),
      },
    },
  }
}
