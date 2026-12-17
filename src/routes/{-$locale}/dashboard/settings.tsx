import { createFileRoute, useHydrated } from '@tanstack/react-router'
import { CircleCheck, Copy } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { Turnstile } from '#/components/Turnstile'
import { ErrorText, Spinner, formatDate } from '#/components/ui'
import { site } from '#/config/site'
import { ApiRequestError, api, errorCode } from '#/lib/api'
import { mcpClientConfig } from '#/lib/developer-api'
import { useContent, useLocale, useLocalePath } from '#/lib/i18n'
import { useSession } from '#/lib/session'

export const Route = createFileRoute('/{-$locale}/dashboard/settings')({
  component: SettingsPage,
})

function SettingsPage() {
  const c = useContent()
  const s = c.settings
  const locale = useLocale()
  const lp = useLocalePath()
  const { user, signOut } = useSession()
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!user) return null

  async function deleteAccount() {
    setDeleting(true)
    setError(null)
    try {
      await api('/api/account', { method: 'DELETE' })
      location.href = lp('/')
    } catch (err) {
      setError(errorCode(err))
      setDeleting(false)
    }
  }

  return (
    <div className="max-w-2xl space-y-8">
      <section className="card space-y-4 p-6">
        <h2 className="font-display text-2xl">{s.profile}</h2>
        <dl className="grid grid-cols-[140px_1fr] gap-y-3 text-sm">
          <dt className="text-muted">{s.email}</dt>
          <dd>{user.email}</dd>
          <dt className="text-muted">{s.memberSince}</dt>
          <dd>{formatDate(user.createdAt, locale)}</dd>
        </dl>
        <button
          type="button"
          className="btn-ghost"
          onClick={async () => {
            await signOut()
            location.href = lp('/')
          }}
        >
          {s.signOut}
        </button>
      </section>
      <ReferralCard />
      <RedeemCard />
      {site.apiKeys.enabled ? <ApiKeysCard /> : null}
      <section className="card space-y-4 p-6">
        <h2 className="font-display text-2xl">{s.dataTitle}</h2>
        <p className="text-sm leading-6 text-muted">{s.dataBody}</p>
        <a href="/api/account/export" className="btn-ghost" download data-testid="export-data">
          {s.dataButton}
        </a>
      </section>
      <section className="space-y-4 rounded-2xl border border-red-300 p-6 dark:border-red-900">
        <h2 className="font-display text-2xl text-red-700 dark:text-red-400">{s.dangerTitle}</h2>
        <p className="text-sm leading-6 text-muted">{s.dangerBody}</p>
        <label className="block space-y-1.5 text-sm">
          <span>{s.confirmLabel}</span>
          <input className="input max-w-xs" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} data-testid="delete-confirm" />
        </label>
        <ErrorText code={error} />
        <button type="button" className="btn-danger" disabled={confirmText !== 'DELETE' || deleting} onClick={deleteAccount} data-testid="delete-account">
          {deleting ? <Spinner /> : null} {s.deleteButton}
        </button>
      </section>
    </div>
  )
}

type Referral = { enabled: false } | { enabled: true; url: string; rewardCredits: number; invited: number; rewarded: number; credits: number }

// 邀请好友：关闭邀请奖励（site.referralRewardCredits = 0）或加载失败时不显示
function ReferralCard() {
  const s = useContent().settings
  const [referral, setReferral] = useState<Referral | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    api<Referral>('/api/referral')
      .then(setReferral)
      .catch(() => setReferral(null))
  }, [])

  if (!referral?.enabled) return null
  const { url } = referral

  async function copy() {
    await navigator.clipboard.writeText(url)
    setCopied(true)
  }

  return (
    <section className="card space-y-4 p-6" data-testid="referral-card">
      <h2 className="font-display text-2xl">{s.referralTitle}</h2>
      <p className="text-sm leading-6 text-muted">{s.referralBody(referral.rewardCredits)}</p>
      <div className="flex flex-wrap gap-2">
        <input className="input max-w-sm font-mono text-sm" readOnly value={url} aria-label={s.referralTitle} onFocus={(e) => e.target.select()} data-testid="referral-link" />
        <button type="button" className="btn-ghost" onClick={copy}>
          {copied ? <CircleCheck className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />} {copied ? s.referralCopied : s.referralCopy}
        </button>
      </div>
      <p className="text-sm text-muted" data-testid="referral-stats">
        {s.referralStats(referral.invited, referral.rewarded, referral.credits)}
      </p>
    </section>
  )
}

// 兑换码：成功后刷新会话里的余额；失败或成功都要换一个 Turnstile token（单次有效）
function RedeemCard() {
  const c = useContent()
  const s = c.settings
  const locale = useLocale()
  const { config, refresh } = useSession()
  const hydrated = useHydrated()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ credits: number; expiresAt: string | null } | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [resetKey, setResetKey] = useState(0)
  const siteKey = config?.turnstileSiteKey ?? null

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      setResult(await api<{ credits: number; expiresAt: string | null }>('/api/redeem', { json: { code, turnstileToken: token } }))
      setCode('')
      await refresh()
    } catch (err) {
      setError(errorCode(err))
    } finally {
      setBusy(false)
      setToken(null)
      setResetKey((n) => n + 1)
    }
  }

  return (
    <section className="card space-y-4 p-6">
      <h2 className="font-display text-2xl">{s.redeemTitle}</h2>
      <p className="text-sm leading-6 text-muted">{s.redeemBody}</p>
      <form onSubmit={submit} className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <input
            className="input max-w-xs font-mono uppercase"
            required
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            placeholder="XXXX-XXXX-XXXX"
            aria-label={s.redeemTitle}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            data-testid="redeem-code"
          />
          <button type="submit" className="btn-primary" disabled={!hydrated || busy || !code.trim() || Boolean(siteKey && !token)} data-testid="redeem-submit">
            {busy ? <Spinner /> : null} {s.redeemButton}
          </button>
        </div>
        {siteKey ? <Turnstile siteKey={siteKey} onToken={setToken} resetKey={resetKey} /> : null}
      </form>
      {result ? (
        <p className="flex items-center gap-2 text-sm font-medium" data-testid="redeem-success">
          <CircleCheck className="size-5 text-emerald-600" /> {s.redeemSuccess(result.credits, result.expiresAt ? formatDate(result.expiresAt, locale) : null)}
        </p>
      ) : null}
      <ErrorText code={error} />
    </section>
  )
}

type ApiKeyMeta = {
  id: string
  name: string
  keyPrefix: string
  dailyCreditLimit: number
  dailyCreditsUsedToday: number
  lastUsedAt: string | null
  revokedAt: string | null
  createdAt: string
}

type ApiKeyList = { apiKeys: ApiKeyMeta[]; maxActiveKeys: number; maxDailyCreditLimit: number; defaultDailyCreditLimit: number; requireCaptcha: boolean }

// lib/api.ts 的 api() 只支持 GET / POST / DELETE：改日限额用 PATCH，错误码解析与 api() 保持一致
async function patchApiKey(id: string, dailyCreditLimit: number) {
  const response = await fetch(`/api/account/api-keys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dailyCreditLimit }),
  })
  const data = (await response.json().catch(() => null)) as { error?: string; message?: string } | null
  if (!response.ok) throw new ApiRequestError(response.status, data?.error ?? `http_${response.status}`, data?.message)
}

// 开发者 API Key（REST /api/v1 与 Remote MCP）：只在 site.apiKeys.enabled 时渲染。明文只在创建成功时显示一次；
// 吊销用内联二次确认（不用 window.confirm）；未付费账号每次新建都要过 Turnstile（requireCaptcha 由服务端判断）
function ApiKeysCard() {
  const s = useContent().settings
  const k = s.apiKeys
  const locale = useLocale()
  const lp = useLocalePath()
  const { config } = useSession()
  const hydrated = useHydrated()
  const [data, setData] = useState<ApiKeyList | null>(null)
  const [name, setName] = useState('')
  const [limit, setLimit] = useState(String(site.apiKeys.defaultDailyCreditLimit))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [copied, setCopied] = useState<'key' | 'mcp' | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [limits, setLimits] = useState<Record<string, string>>({})
  const [token, setToken] = useState<string | null>(null)
  const [resetKey, setResetKey] = useState(0)
  const siteKey = config?.turnstileSiteKey ?? null
  const needCaptcha = Boolean(siteKey && data?.requireCaptcha)
  const docsUrl = site.mcp.docsUrl

  async function load() {
    try {
      setData(await api<ApiKeyList>('/api/account/api-keys'))
    } catch (err) {
      setError(errorCode(err))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (err) {
      setError(errorCode(err))
    } finally {
      setBusy(false)
    }
  }

  function create(event: FormEvent) {
    event.preventDefault()
    void run(async () => {
      try {
        const created = await api<{ secretKey: string }>('/api/account/api-keys', {
          json: { name, dailyCreditLimit: Number(limit), turnstileToken: token },
        })
        setSecret(created.secretKey)
        setCopied(null)
        setName('')
      } finally {
        if (needCaptcha) {
          setToken(null)
          setResetKey((n) => n + 1)
        }
      }
    })
  }

  async function copy(kind: 'key' | 'mcp', text: string) {
    await navigator.clipboard.writeText(text)
    setCopied(kind)
  }

  const active = data?.apiKeys.filter((key) => !key.revokedAt) ?? []

  return (
    <section className="card space-y-4 p-6" data-testid="api-keys-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-2xl">{k.title}</h2>
        {docsUrl ? (
          <a href={docsUrl.startsWith('/') ? lp(docsUrl) : docsUrl} className="text-sm underline underline-offset-4">
            {k.docsLink}
          </a>
        ) : null}
      </div>
      <p className="text-sm leading-6 text-muted">{k.body}</p>
      {secret ? (
        <div className="space-y-2 rounded-xl border border-amber-400 p-4" data-testid="api-key-secret">
          <p className="text-sm font-medium">{k.secretTitle}</p>
          <p className="text-sm text-amber-700 dark:text-amber-300">{k.secretWarning}</p>
          <input
            className="input w-full font-mono text-xs"
            readOnly
            value={secret}
            aria-label={k.secretTitle}
            onFocus={(e) => e.target.select()}
            data-testid="api-key-secret-value"
          />
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost" onClick={() => copy('key', secret)}>
              {copied === 'key' ? <CircleCheck className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />} {copied === 'key' ? k.copied : k.copyKey}
            </button>
            {site.mcp.enabled ? (
              <button type="button" className="btn-ghost" onClick={() => copy('mcp', mcpClientConfig(location.origin))}>
                {copied === 'mcp' ? <CircleCheck className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}{' '}
                {copied === 'mcp' ? k.copied : k.copyMcpConfig}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {data ? (
        data.apiKeys.length === 0 ? (
          <p className="text-sm text-muted">{k.empty}</p>
        ) : (
          <ul className="divide-y divide-[var(--color-border,#e5e5e5)]" data-testid="api-key-list">
            {data.apiKeys.map((key) => (
              <li key={key.id} className="space-y-2 py-3" data-testid="api-key-row">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{key.name}</span>
                  <code className="text-xs text-muted">{key.keyPrefix}…</code>
                </div>
                {key.revokedAt ? (
                  <p className="text-xs text-muted">
                    {k.revoked} · {formatDate(key.revokedAt, locale)}
                  </p>
                ) : (
                  <>
                    <p className="text-xs text-muted">
                      {k.usage(key.dailyCreditsUsedToday, key.dailyCreditLimit)} · {k.lastUsed(key.lastUsedAt ? formatDate(key.lastUsedAt, locale) : null)}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        className="input w-28"
                        type="number"
                        min={0}
                        max={data.maxDailyCreditLimit}
                        step={1}
                        aria-label={k.limitLabel}
                        value={limits[key.id] ?? String(key.dailyCreditLimit)}
                        onChange={(e) => setLimits((prev) => ({ ...prev, [key.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="btn-ghost"
                        disabled={busy}
                        onClick={() => void run(() => patchApiKey(key.id, Number(limits[key.id] ?? key.dailyCreditLimit)))}
                      >
                        {k.saveLimit}
                      </button>
                      {confirming === key.id ? (
                        <>
                          <button
                            type="button"
                            className="btn-danger"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await api(`/api/account/api-keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' })
                                setConfirming(null)
                              })
                            }
                            data-testid="api-key-confirm-revoke"
                          >
                            {k.confirmRevoke}
                          </button>
                          <button type="button" className="btn-ghost" onClick={() => setConfirming(null)}>
                            {k.cancel}
                          </button>
                        </>
                      ) : (
                        <button type="button" className="btn-ghost" onClick={() => setConfirming(key.id)} data-testid="api-key-revoke">
                          {k.revoke}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )
      ) : null}
      <form onSubmit={create} className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1 text-sm">
            <span className="block text-muted">{k.nameLabel}</span>
            <input
              className="input w-56"
              required
              maxLength={64}
              placeholder={k.namePlaceholder}
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="api-key-name"
            />
          </label>
          <label className="space-y-1 text-sm">
            <span className="block text-muted">{k.limitLabel}</span>
            <input
              className="input w-28"
              type="number"
              min={0}
              max={data?.maxDailyCreditLimit ?? site.apiKeys.maxDailyCreditLimit}
              step={1}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              data-testid="api-key-limit"
            />
          </label>
          <button
            type="submit"
            className="btn-primary"
            disabled={!hydrated || busy || !name.trim() || (data ? active.length >= data.maxActiveKeys : false) || (needCaptcha && !token)}
            data-testid="api-key-create"
          >
            {busy ? <Spinner /> : null} {k.create}
          </button>
        </div>
        {data ? <p className="text-xs text-muted">{k.maxKeys(data.maxActiveKeys)}</p> : null}
        {needCaptcha && siteKey ? <Turnstile siteKey={siteKey} onToken={setToken} resetKey={resetKey} /> : null}
      </form>
      <ErrorText code={error} />
    </section>
  )
}
