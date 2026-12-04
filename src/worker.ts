import type { Disposable, JsonValue, OrcaWorkerApi, Tone } from 'orca/worker'
import type {
  JenkinsActiveBuild,
  JenkinsArtifact,
  JenkinsBuildDetail,
  JenkinsBuildSummary,
  JenkinsChange,
  JenkinsConfigSummary,
  JenkinsConsoleLog,
  JenkinsDashboardData,
  JenkinsExecutorSummary,
  JenkinsJob,
  JenkinsJobDetail,
  JenkinsJobStatus,
  JenkinsParameterChoices,
  JenkinsParameterDef,
  JenkinsQueueItem,
  JenkinsStage
} from './protocol'
import './protocol'

export const CURRENT_VERSION = '1.1.0'
const CACHE_KEY = 'cachedDashboard'
const CONFIG_STORAGE_KEY = 'jenkinsConfig'
const FAVORITES_STORAGE_KEY = 'jenkinsFavorites'
const SECRET_TOKEN_KEY = 'apiToken'
const DEFAULT_POLL_INTERVAL_SEC = 30
const MIN_POLL_INTERVAL_SEC = 10
const MAX_POLL_INTERVAL_SEC = 3600
const REQUEST_TIMEOUT_MS = 12000
// Panel requests are capped at 1 MiB of JSON; keep the console tail well below that so
// escaping and the surrounding fields still fit.
const CONSOLE_TAIL_BYTES = 384 * 1024
const MAX_RECENT_VALUES = 15

type JenkinsConfig = {
  jenkinsUrl: string
  username: string
  apiToken: string
  pollIntervalSec: number
  viewName: string
  listParameters: string[]
  dashboardParameters: string[]
}

type RawParameterAction = { parameters?: Array<{ name?: string; value?: unknown }> }

type RawJenkinsBuild = {
  number?: number
  result?: string | null
  building?: boolean
  timestamp?: number
  duration?: number
  estimatedDuration?: number
  url?: string
  displayName?: string
  actions?: Array<{
    causes?: Array<{ shortDescription?: string }>
    parameters?: Array<{ name?: string; value?: unknown }>
  }>
}

type RawJenkinsJob = {
  name?: string
  fullName?: string
  url?: string
  color?: string
  buildable?: boolean
  inQueue?: boolean
  healthReport?: Array<{ score?: number }>
  lastBuild?: RawJenkinsBuild | null
  jobs?: RawJenkinsJob[]
}

type RawJenkinsQueueItem = {
  id?: number
  why?: string
  stuck?: boolean
  blocked?: boolean
  buildable?: boolean
  inQueueSince?: number
  url?: string
  task?: { name?: string; fullName?: string; url?: string; nextBuildNumber?: number }
  executable?: { number?: number }
}

type RawJenkinsParameterDef = {
  _class?: string
  name?: string
  type?: string
  description?: string
  defaultParameterValue?: { value?: unknown }
  choices?: string[]
}

let startupTimer: ReturnType<typeof setTimeout> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let activeAbort: AbortController | null = null
let currentPollSec = DEFAULT_POLL_INTERVAL_SEC
let suppressSettingsReload = false
let isDeactivated = false
let hasCompletedInitialPoll = false
const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
const previousBuildStates = new Map<string, { number: number; building: boolean; result: string | null }>()
const disposables: Disposable[] = []

function scheduleTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = setTimeout(() => {
    pendingTimers.delete(t)
    if (!isDeactivated) fn()
  }, ms)
  pendingTimers.add(t)
  return t
}

function cleanJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return String(err)
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

function clampPollInterval(sec: unknown): number {
  const num = typeof sec === 'number' ? sec : Number(sec)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_POLL_INTERVAL_SEC
  return Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, Math.round(num)))
}

function maskToken(token: string): string {
  if (!token) return ''
  if (token.length <= 10) return '••••••••'
  return `${token.slice(0, 4)}••••${token.slice(-4)}`
}

function encodeBasicAuth(username: string, token: string): string {
  const raw = `${username}:${token}`
  if (typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(raw)
    let binary = ''
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i] ?? 0)
    }
    return `Basic ${btoa(binary)}`
  }
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
}

export function jobApiPath(fullName: string): string {
  const parts = fullName
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return ''
  return parts.map((p) => `/job/${encodeURIComponent(p)}`).join('')
}

export function mapJobStatus(color: string | undefined, building: boolean | undefined): JenkinsJobStatus {
  const c = (color ?? '').toLowerCase()
  if (building || c.endsWith('_anime')) return 'building'
  if (c === 'blue') return 'success'
  if (c === 'red') return 'failed'
  if (c === 'yellow') return 'unstable'
  if (c === 'aborted') return 'aborted'
  if (c === 'disabled') return 'disabled'
  return 'not_built'
}

export function incrementVersion(version: string): string {
  const trimmed = version.trim()
  if (!trimmed) return trimmed
  const match = /^(.*?)(\d+)([^\d]*)$/.exec(trimmed)
  if (!match) return trimmed
  const [, prefix, numStr, suffix] = match
  const nextNum = parseInt(numStr, 10) + 1
  const padded =
    numStr.length > 1 && numStr.startsWith('0')
      ? String(nextNum).padStart(numStr.length, '0')
      : String(nextNum)
  return `${prefix}${padded}${suffix}`
}

function extractVersionFromParams(params: Record<string, string>): string | undefined {
  const entries = Object.entries(params).filter(([, v]) => v.trim().length > 0)
  if (entries.length === 0) return undefined

  const exactOrder = [
    'version',
    'app_version',
    'release_version',
    'build_version',
    'image_version',
    'tag',
    'image_tag',
    'ver'
  ]
  for (const key of exactOrder) {
    const found = entries.find(([k]) => k.toLowerCase() === key)
    if (found) return found[1].trim()
  }

  const containsVersion = entries.find(([k]) => /version/i.test(k))
  if (containsVersion) return containsVersion[1].trim()

  const suffixMatch = entries.find(([k]) => /(^|[_-])(ver|tag)$/i.test(k))
  if (suffixMatch) return suffixMatch[1].trim()

  return undefined
}

export function extractParameters(actions: RawParameterAction[] | undefined): Record<string, string> {
  const parameters: Record<string, string> = {}
  if (!Array.isArray(actions)) return parameters
  for (const action of actions) {
    if (!Array.isArray(action?.parameters)) continue
    for (const p of action.parameters) {
      if (!p?.name || p.value === undefined || p.value === null) continue
      if (typeof p.value === 'string' || typeof p.value === 'number' || typeof p.value === 'boolean') {
        parameters[p.name] = String(p.value)
      }
    }
  }
  return parameters
}

export function parseListParameters(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : ''
  return Array.from(
    new Set(
      text
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  )
}

export function collectRecentValues(builds: JenkinsBuildSummary[], name: string): string[] {
  const seen = new Set<string>()
  for (const b of builds) {
    const value = b.parameters?.[name]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    if (seen.size >= MAX_RECENT_VALUES) break
  }
  return Array.from(seen)
}

export function isGitParameter(className: string | undefined, type: string | undefined): boolean {
  if (className && /gitparameter/i.test(className)) return true
  return /^PT_(BRANCH|TAG|BRANCH_TAG|REVISION|PULL_REQUEST)$/.test(String(type ?? ''))
}

function normalizeBuild(raw: RawJenkinsBuild): JenkinsBuildSummary {
  let cause: string | undefined
  if (Array.isArray(raw.actions)) {
    for (const action of raw.actions) {
      if (!cause && Array.isArray(action?.causes) && action.causes.length > 0) {
        const desc = action.causes[0]?.shortDescription
        if (typeof desc === 'string' && desc.trim()) {
          cause = desc.trim()
        }
      }
    }
  }
  const parameters = extractParameters(raw.actions)

  const version = extractVersionFromParams(parameters)
  const hasParams = Object.keys(parameters).length > 0

  return {
    number: Number(raw.number ?? 0),
    result: raw.result ?? null,
    building: Boolean(raw.building),
    timestamp: Number(raw.timestamp ?? 0),
    duration: Number(raw.duration ?? 0),
    ...(typeof raw.estimatedDuration === 'number' ? { estimatedDuration: raw.estimatedDuration } : {}),
    url: String(raw.url ?? ''),
    ...(typeof raw.displayName === 'string' && raw.displayName ? { displayName: raw.displayName } : {}),
    ...(cause ? { cause } : {}),
    ...(version ? { version } : {}),
    ...(hasParams ? { parameters } : {})
  }
}

export function flattenJobs(
  rawJobs: RawJenkinsJob[],
  favorites: Set<string>,
  parentPath = ''
): JenkinsJob[] {
  const result: JenkinsJob[] = []
  for (const item of rawJobs) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name ?? '')
    const fullName = String(item.fullName ?? (parentPath ? `${parentPath}/${name}` : name))

    if (Array.isArray(item.jobs) && item.jobs.length > 0 && !item.color) {
      result.push(...flattenJobs(item.jobs, favorites, fullName))
      continue
    }

    if (Array.isArray(item.jobs) && !item.color) {
      // Empty folder
      continue
    }

    const lastBuild = item.lastBuild ? normalizeBuild(item.lastBuild) : null
    const building = Boolean(lastBuild?.building || (item.color ?? '').endsWith('_anime'))
    const status = mapJobStatus(item.color, building)
    const slashIdx = fullName.lastIndexOf('/')
    const folder = slashIdx > 0 ? fullName.slice(0, slashIdx) : undefined
    const healthScore =
      Array.isArray(item.healthReport) && typeof item.healthReport[0]?.score === 'number'
        ? item.healthReport[0].score
        : null

    result.push({
      fullName,
      name: name || fullName,
      ...(folder ? { folder } : {}),
      color: String(item.color ?? 'notbuilt'),
      status,
      building,
      url: String(item.url ?? ''),
      buildable: item.buildable !== false,
      inQueue: Boolean(item.inQueue),
      lastBuild,
      healthScore,
      isFavorite: favorites.has(fullName)
    })
  }
  return result
}

function summarizeConfig(config: JenkinsConfig): JenkinsConfigSummary {
  return {
    jenkinsUrl: config.jenkinsUrl,
    username: config.username,
    hasToken: Boolean(config.apiToken),
    tokenPreview: maskToken(config.apiToken),
    pollIntervalSec: config.pollIntervalSec,
    viewName: config.viewName,
    listParameters: config.listParameters,
    dashboardParameters: config.dashboardParameters
  }
}

async function readFavorites(orca: OrcaWorkerApi): Promise<Set<string>> {
  try {
    const raw = await orca.storage.get(FAVORITES_STORAGE_KEY)
    if (Array.isArray(raw)) {
      return new Set(raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))
    }
  } catch {
    // Ignore storage read error
  }
  return new Set()
}

async function readConfig(orca: OrcaWorkerApi): Promise<JenkinsConfig> {
  const [
    urlSetting,
    userSetting,
    tokenSetting,
    pollSetting,
    viewSetting,
    listParamsSetting,
    dashboardParamsSetting,
    secretToken,
    storedRaw
  ] = await Promise.all([
    orca.settings.get('jenkinsUrl'),
    orca.settings.get('username'),
    orca.settings.get('apiToken'),
    orca.settings.get('pollIntervalSec'),
    orca.settings.get('viewName'),
    orca.settings.get('listParameters'),
    orca.settings.get('dashboardParameters'),
    orca.secrets.get(SECRET_TOKEN_KEY),
    orca.storage.get(CONFIG_STORAGE_KEY)
  ])

  const stored =
    storedRaw && typeof storedRaw === 'object' && !Array.isArray(storedRaw)
      ? (storedRaw as Record<string, unknown>)
      : {}

  const jenkinsUrl = normalizeUrl(
    String(urlSetting ?? '') || (typeof stored.jenkinsUrl === 'string' ? stored.jenkinsUrl : '')
  )
  const username = (
    String(userSetting ?? '') || (typeof stored.username === 'string' ? stored.username : '')
  ).trim()
  const apiToken = (
    secretToken ||
    String(tokenSetting ?? '') ||
    (typeof stored.apiToken === 'string' ? stored.apiToken : '')
  ).trim()
  const pollIntervalSec = clampPollInterval(pollSetting ?? stored.pollIntervalSec)
  const viewName = (
    String(viewSetting ?? '') || (typeof stored.viewName === 'string' ? stored.viewName : '')
  ).trim()
  const listParameters = parseListParameters(
    String(listParamsSetting ?? '') ||
      (typeof stored.listParameters === 'string' ? stored.listParameters : '')
  )
  const dashboardParameters = parseListParameters(
    String(dashboardParamsSetting ?? '') ||
      (typeof stored.dashboardParameters === 'string' ? stored.dashboardParameters : '')
  )

  return {
    jenkinsUrl,
    username,
    apiToken,
    pollIntervalSec,
    viewName,
    listParameters,
    dashboardParameters
  }
}

function isConfigured(config: JenkinsConfig): boolean {
  return Boolean(config.jenkinsUrl && config.username && config.apiToken)
}

async function jenkinsFetch(
  config: JenkinsConfig,
  path: string,
  options: {
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
  } = {}
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort()
    } else {
      options.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
  }

  try {
    const url = `${config.jenkinsUrl}${path.startsWith('/') ? path : `/${path}`}`
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      signal: controller.signal,
      headers: {
        Authorization: encodeBasicAuth(config.username, config.apiToken),
        Accept: 'application/json, text/plain, */*',
        ...(options.headers ?? {})
      },
      ...(options.body !== undefined ? { body: options.body } : {})
    })
    return res
  } finally {
    clearTimeout(timer)
  }
}

async function jenkinsJson<T>(
  config: JenkinsConfig,
  path: string,
  signal?: AbortSignal
): Promise<T> {
  const res = await jenkinsFetch(config, path, { signal })
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Authentication failed (${res.status}). Check your username and API token.`)
    }
    const text = await res.text().catch(() => '')
    throw new Error(`Jenkins API error (${res.status}): ${text.slice(0, 160) || res.statusText}`)
  }
  return (await res.json()) as T
}

async function fetchCrumb(
  config: JenkinsConfig,
  signal?: AbortSignal
): Promise<Record<string, string>> {
  try {
    const res = await jenkinsFetch(config, '/crumbIssuer/api/json', { signal })
    if (!res.ok) return {}
    const data = (await res.json()) as { crumbRequestField?: string; crumb?: string }
    if (data.crumbRequestField && data.crumb) {
      return { [data.crumbRequestField]: data.crumb }
    }
  } catch {
    // CSRF protection may be disabled on the Jenkins instance
  }
  return {}
}

/**
 * Reads a response body but keeps only its last `maxBytes`, so a multi-megabyte console log
 * neither sits in memory twice nor exceeds the panel message limit.
 */
export async function readResponseTail(
  res: Response,
  maxBytes: number
): Promise<{ text: string; totalBytes: number; omittedBytes: number }> {
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null
  if (!reader) {
    const full = await res.text()
    const bytes = new TextEncoder().encode(full)
    if (bytes.length <= maxBytes) {
      return { text: full, totalBytes: bytes.length, omittedBytes: 0 }
    }
    return {
      text: trimToLineStart(new TextDecoder().decode(bytes.subarray(bytes.length - maxBytes))),
      totalBytes: bytes.length,
      omittedBytes: bytes.length - maxBytes
    }
  }

  const chunks: Uint8Array[] = []
  let kept = 0
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value || value.length === 0) continue
    chunks.push(value)
    kept += value.length
    total += value.length
    while (chunks.length > 1 && kept - (chunks[0]?.length ?? 0) >= maxBytes) {
      kept -= chunks.shift()?.length ?? 0
    }
  }

  const joined = new Uint8Array(kept)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.length
  }
  const start = Math.max(0, joined.length - maxBytes)
  const omittedBytes = total - (joined.length - start)
  const text = new TextDecoder().decode(joined.subarray(start))
  return {
    text: omittedBytes > 0 ? trimToLineStart(text) : text,
    totalBytes: total,
    omittedBytes
  }
}

/** Drops the partial first line left over after cutting a log in the middle. */
function trimToLineStart(text: string): string {
  const idx = text.indexOf('\n')
  return idx >= 0 && idx < 4096 ? text.slice(idx + 1) : text
}

/** Removes Jenkins console notes (`ESC[8mha:...ESC[0m`), ANSI colour codes and CR line endings. */
export function cleanConsoleText(raw: string): string {
  return raw
    .replace(/\x1b\[8mha:[^\x1b]*\x1b\[0m/g, '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

type RawChangeSet = {
  items?: Array<{
    commitId?: string
    msg?: string
    author?: { fullName?: string }
    timestamp?: number
  }>
}

type RawJenkinsBuildDetail = RawJenkinsBuild & {
  description?: string | null
  builtOn?: string
  actions?: Array<{
    causes?: Array<{ shortDescription?: string }>
    parameters?: Array<{ name?: string; value?: unknown }>
    lastBuiltRevision?: { SHA1?: string; branch?: Array<{ name?: string }> }
    remoteUrls?: string[]
    failCount?: number
    skipCount?: number
    totalCount?: number
  }>
  changeSets?: RawChangeSet[]
  changeSet?: RawChangeSet
  artifacts?: Array<{ fileName?: string; relativePath?: string }>
}

export function normalizeBuildDetail(
  fullName: string,
  raw: RawJenkinsBuildDetail,
  stages: JenkinsStage[] | undefined
): JenkinsBuildDetail {
  const causes: string[] = []
  const revisions: JenkinsBuildDetail['revisions'] = []
  let tests: JenkinsBuildDetail['tests']
  for (const action of raw.actions ?? []) {
    for (const c of action?.causes ?? []) {
      const desc = c?.shortDescription?.trim()
      if (desc && !causes.includes(desc)) causes.push(desc)
    }
    const rev = action?.lastBuiltRevision
    if (rev?.SHA1 && !revisions.some((r) => r.sha1 === rev.SHA1)) {
      revisions.push({
        sha1: rev.SHA1,
        branches: (rev.branch ?? []).map((b) => String(b?.name ?? '')).filter(Boolean),
        remoteUrls: (action.remoteUrls ?? []).map(String)
      })
    }
    if (!tests && typeof action?.totalCount === 'number') {
      tests = {
        failCount: Number(action.failCount ?? 0),
        skipCount: Number(action.skipCount ?? 0),
        totalCount: action.totalCount
      }
    }
  }

  const changeSets = [...(raw.changeSets ?? []), ...(raw.changeSet ? [raw.changeSet] : [])]
  const changes: JenkinsChange[] = []
  for (const set of changeSets) {
    for (const item of set?.items ?? []) {
      if (!item?.commitId) continue
      changes.push({
        commitId: item.commitId,
        message: String(item.msg ?? '').trim(),
        author: String(item.author?.fullName ?? ''),
        ...(typeof item.timestamp === 'number' ? { timestamp: item.timestamp } : {})
      })
    }
  }

  const artifacts: JenkinsArtifact[] = (raw.artifacts ?? [])
    .filter((a) => a?.relativePath)
    .map((a) => ({ fileName: String(a.fileName ?? a.relativePath), relativePath: String(a.relativePath) }))

  return {
    fullName,
    build: normalizeBuild(raw),
    ...(raw.description ? { description: String(raw.description) } : {}),
    ...(raw.builtOn ? { builtOn: raw.builtOn } : {}),
    causes,
    revisions,
    ...(tests ? { tests } : {}),
    changes,
    artifacts,
    ...(stages ? { stages } : {})
  }
}

/** Pipeline stages from the Pipeline Stage View plugin; undefined when it is not installed. */
async function fetchStages(
  config: JenkinsConfig,
  path: string,
  buildNumber: number,
  signal?: AbortSignal
): Promise<JenkinsStage[] | undefined> {
  try {
    const res = await jenkinsFetch(config, `${path}/${buildNumber}/wfapi/describe`, { signal })
    if (!res.ok) return undefined
    const data = (await res.json()) as {
      stages?: Array<{
        id?: string
        name?: string
        status?: string
        durationMillis?: number
        startTimeMillis?: number
      }>
    }
    if (!Array.isArray(data.stages)) return undefined
    return data.stages.map((s, i) => ({
      id: String(s.id ?? i),
      name: String(s.name ?? `Stage ${i + 1}`),
      status: String(s.status ?? 'UNKNOWN'),
      durationMs: Number(s.durationMillis ?? 0),
      ...(typeof s.startTimeMillis === 'number' ? { startTimeMillis: s.startTimeMillis } : {})
    }))
  } catch {
    return undefined
  }
}

const DEFAULT_GIT_PARAMETER_CLASS = 'net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition'

/**
 * Asks the Git Parameter plugin for the branches/tags it would offer in the Jenkins UI (the same
 * `fillValueItems` URL its select uses). Newer plugin versions only answer POST (with a crumb),
 * older ones GET.
 */
async function fetchGitParameterChoices(
  config: JenkinsConfig,
  path: string,
  name: string,
  className: string | undefined,
  signal?: AbortSignal
): Promise<string[]> {
  // The class comes from the job's API; only allow a plain Java class name in the URL path.
  const descriptor =
    className && /^[\w.$]+$/.test(className) ? className : DEFAULT_GIT_PARAMETER_CLASS
  const endpoint = `${path}/descriptorByName/${descriptor}/fillValueItems?param=${encodeURIComponent(name)}`
  let res = await jenkinsFetch(config, endpoint, { signal })
  if (res.status === 403 || res.status === 405) {
    const crumb = await fetchCrumb(config, signal)
    res = await jenkinsFetch(config, endpoint, { method: 'POST', headers: crumb, signal })
  }
  if (!res.ok) {
    throw new Error(`Jenkins answered ${res.status} for the Git Parameter choices`)
  }
  const data = (await res.json()) as { values?: Array<{ name?: string; value?: string }> }
  const values = (data.values ?? [])
    .map((v) => String(v?.value ?? v?.name ?? '').trim())
    // The plugin reports problems as entries starting with "!" (e.g. "!No Git repository configured").
    .filter((v) => v && !v.startsWith('!'))
  return Array.from(new Set(values))
}

export function isActiveChoicesParameter(className: string | undefined): boolean {
  return Boolean(className && /^org\.biouno\.unochoice\./.test(className))
}

function decodeHtml(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&')
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const m of tag.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) {
    const key = (m[1] ?? '').toLowerCase()
    if (!key || key === 'input' || key === 'option' || key === 'select') continue
    attrs[key] = decodeHtml(m[2] ?? m[3] ?? '')
  }
  return attrs
}

/**
 * Reads the choices of one parameter from Jenkins' "Build with Parameters" form. Active Choices
 * runs its Groovy script while rendering that page, and its REST API does not expose the result.
 * Each parameter block starts with `<input name="name" value="PARAM">`; its choices are the
 * following check boxes, radio buttons or select options up to the next parameter.
 */
export function parseBuildFormChoices(html: string, name: string): JenkinsParameterChoices {
  const inputs = Array.from(html.matchAll(/<input\b[^>]*>/gi))
  const start = inputs.find((m) => {
    const attrs = parseAttributes(m[0])
    return attrs.name === 'name' && attrs.value === name
  })
  if (!start || start.index === undefined) {
    return { choices: [], error: `Parameter ${name} not found on the build page` }
  }
  const from = start.index + start[0].length
  const next = inputs.find((m) => {
    if (m.index === undefined || m.index < from) return false
    return parseAttributes(m[0]).name === 'name'
  })
  const section = html.slice(from, next?.index ?? html.length)

  const choices: string[] = []
  const selected: string[] = []
  let multiple = /<select\b[^>]*\bmultiple\b/i.test(section)
  for (const m of section.matchAll(/<input\b[^>]*>/gi)) {
    const attrs = parseAttributes(m[0])
    const type = (attrs.type ?? '').toLowerCase()
    if (attrs.name !== 'value' || (type !== 'checkbox' && type !== 'radio')) continue
    if (type === 'checkbox') multiple = true
    const value = attrs.value ?? ''
    if (!value || choices.includes(value)) continue
    choices.push(value)
    if ('checked' in attrs && attrs.checked !== 'false') selected.push(value)
  }
  for (const m of section.matchAll(/<option\b([^>]*)>/gi)) {
    const attrs = parseAttributes(m[0])
    const value = attrs.value ?? ''
    if (!value || choices.includes(value)) continue
    choices.push(value)
    if ('selected' in attrs && attrs.selected !== 'false') selected.push(value)
  }
  return { choices, ...(selected.length > 0 ? { selected } : {}), ...(multiple ? { multiple } : {}) }
}

function computeCounts(jobs: JenkinsJob[], queue: JenkinsQueueItem[]) {
  let building = 0
  let failed = 0
  let unstable = 0
  let success = 0
  for (const job of jobs) {
    if (job.status === 'building') building += 1
    else if (job.status === 'failed') failed += 1
    else if (job.status === 'unstable') unstable += 1
    else if (job.status === 'success') success += 1
  }
  return {
    building,
    failed,
    unstable,
    success,
    total: jobs.length,
    queue: queue.length
  }
}

type RawJenkinsExecutable = {
  url?: string
  fullDisplayName?: string
  number?: number
  timestamp?: number
  estimatedDuration?: number
  actions?: RawParameterAction[]
}

type RawJenkinsComputerRes = {
  busyExecutors?: number
  totalExecutors?: number
  computer?: Array<{
    displayName?: string
    executors?: Array<{ currentExecutable?: RawJenkinsExecutable | null }>
    oneOffExecutors?: Array<{ currentExecutable?: RawJenkinsExecutable | null }>
  }>
}

function extractJobFullNameFromUrl(url: string): string {
  const matches = Array.from(url.matchAll(/\/job\/([^/]+)/g))
  if (matches.length === 0) return ''
  return matches.map((m) => decodeURIComponent(m[1] ?? '')).filter(Boolean).join('/')
}

function extractActiveBuilds(res: RawJenkinsComputerRes): JenkinsActiveBuild[] {
  const active: JenkinsActiveBuild[] = []
  const seen = new Set<string>()
  for (const node of res.computer ?? []) {
    const executorName = node?.displayName || 'Executor'
    const allExecs = [...(node?.executors ?? []), ...(node?.oneOffExecutors ?? [])]
    for (const ex of allExecs) {
      const cur = ex?.currentExecutable
      if (!cur || !cur.url) continue
      const url = String(cur.url)
      if (seen.has(url)) continue
      seen.add(url)
      const jobFullName = extractJobFullNameFromUrl(url)
      const number = Number(cur.number ?? 0)
      const parameters = extractParameters(cur.actions)
      active.push({
        jobFullName: jobFullName || String(cur.fullDisplayName ?? 'Running Build'),
        displayName: String(cur.fullDisplayName ?? (jobFullName ? `${jobFullName} #${number}` : `#${number}`)),
        number,
        building: true,
        result: null,
        timestamp: Number(cur.timestamp ?? Date.now()),
        duration: Math.max(0, Date.now() - Number(cur.timestamp ?? Date.now())),
        ...(typeof cur.estimatedDuration === 'number'
          ? { estimatedDuration: cur.estimatedDuration }
          : {}),
        url,
        executor: executorName,
        ...(Object.keys(parameters).length > 0 ? { parameters } : {})
      })
    }
  }
  return active
}

function emptyDashboard(config: JenkinsConfig, extra?: Partial<JenkinsDashboardData>): JenkinsDashboardData {
  return cleanJson({
    jobs: [],
    queue: [],
    activeBuilds: [],
    executors: { busy: 0, total: 0 },
    counts: { building: 0, failed: 0, unstable: 0, success: 0, total: 0, queue: 0 },
    fetchedAt: Date.now(),
    needsSetup: !isConfigured(config),
    config: summarizeConfig(config),
    currentVersion: CURRENT_VERSION,
    ...extra
  })
}

async function notifyStatusTransitions(orca: OrcaWorkerApi, jobs: JenkinsJob[]): Promise<void> {
  if (!hasCompletedInitialPoll) {
    for (const job of jobs) {
      if (job.lastBuild) {
        previousBuildStates.set(job.fullName, {
          number: job.lastBuild.number,
          building: job.lastBuild.building,
          result: job.lastBuild.result
        })
      }
    }
    hasCompletedInitialPoll = true
    return
  }

  for (const job of jobs) {
    const current = job.lastBuild
    if (!current) continue
    const prev = previousBuildStates.get(job.fullName)
    previousBuildStates.set(job.fullName, {
      number: current.number,
      building: current.building,
      result: current.result
    })

    if (!prev) continue
    const finishedNow =
      !current.building &&
      (prev.building || current.number > prev.number) &&
      current.result !== null

    if (!finishedNow) continue

    if (current.result === 'FAILURE' || current.result === 'UNSTABLE') {
      if (orca.host.has('notifications.show')) {
        try {
          await orca.host.call('notifications.show', {
            title: `Jenkins Build ${current.result}`,
            body: `${job.fullName} #${current.number}`
          })
        } catch {
          // Optional notification
        }
      }
    } else if (current.result === 'SUCCESS' && prev.building) {
      if (orca.host.has('notifications.show')) {
        try {
          await orca.host.call('notifications.show', {
            title: 'Jenkins Build Succeeded',
            body: `${job.fullName} #${current.number}`
          })
        } catch {
          // Optional notification
        }
      }
    }
  }
}

function updateStatusBar(orca: OrcaWorkerApi, data: JenkinsDashboardData): void {
  if (!orca.statusBar) return
  if (data.needsSetup) {
    orca.statusBar.set('jenkins-status', {
      text: 'Jenkins: Setup',
      tone: 'neutral',
      tooltip: 'Configure Jenkins URL and API Token'
    })
    return
  }

  if (data.error && data.jobs.length === 0) {
    orca.statusBar.set('jenkins-status', {
      text: 'Jenkins: Error',
      tone: 'warning',
      tooltip: data.error
    })
    return
  }

  const { building, failed, unstable, success, total } = data.counts
  const parts: string[] = []
  if (building > 0) parts.push(`⚡${building}`)
  if (failed > 0) parts.push(`✕${failed}`)
  if (unstable > 0) parts.push(`⚠${unstable}`)
  if (parts.length === 0) {
    parts.push(success > 0 ? `✓${success}` : `${total}`)
  }

  let tone: Tone = 'neutral'
  if (building > 0) tone = 'accent'
  else if (failed > 0) tone = 'danger'
  else if (unstable > 0) tone = 'warning'
  else if (success > 0) tone = 'success'

  orca.statusBar.set('jenkins-status', {
    text: `Jenkins ${parts.join(' ')}`,
    tone,
    tooltip: `${building} building · ${failed} failed · ${unstable} unstable · ${success} success (${total} total)`
  })
}

const MAX_DASHBOARD_FAVORITES = 30
const DASHBOARD_RECENT_BUILDS = 25

/**
 * The favorites dashboard shows what is deployed: per Mandant the newest successful build that
 * included it, otherwise the last successful build. Each favorite costs one request for its
 * recent builds (and one more only when none of them succeeded). Only favorites, so the dashboard
 * payload stays small however many jobs Jenkins has.
 */
async function attachLastSuccessfulBuilds(
  config: JenkinsConfig,
  jobs: JenkinsJob[],
  signal?: AbortSignal
): Promise<void> {
  const favorites = jobs.filter((j) => j.isFavorite).slice(0, MAX_DASHBOARD_FAVORITES)
  await Promise.all(
    favorites.map(async (job) => {
      const path = jobApiPath(job.fullName)
      try {
        const raw = await jenkinsJson<{ builds?: RawJenkinsBuild[] }>(
          config,
          `${path}/api/json?tree=${encodeURIComponent(
            `builds[number,result,building,timestamp,duration,estimatedDuration,url,displayName,actions[parameters[name,value]]]{0,${DASHBOARD_RECENT_BUILDS}}`
          )}`,
          signal
        )
        job.recentBuilds = (raw.builds ?? []).map(normalizeBuild)
      } catch {
        // The dashboard then falls back to the newest build only.
      }
      const success = job.recentBuilds?.find((b) => !b.building && b.result === 'SUCCESS')
      if (success) {
        job.lastSuccessfulBuild = success
        return
      }
      try {
        const res = await jenkinsFetch(
          config,
          `${jobApiPath(job.fullName)}/lastSuccessfulBuild/api/json?tree=${encodeURIComponent(
            'number,result,building,timestamp,duration,url,displayName,actions[parameters[name,value]]'
          )}`,
          { signal }
        )
        // 404: the job never succeeded.
        job.lastSuccessfulBuild = res.ok ? normalizeBuild((await res.json()) as RawJenkinsBuild) : null
      } catch {
        // Leave it unset; the dashboard then only shows the newest build.
      }
    })
  )
}

export async function fetchDashboard(
  orca: OrcaWorkerApi,
  signal?: AbortSignal
): Promise<JenkinsDashboardData> {
  const config = await readConfig(orca)
  if (!isConfigured(config)) {
    const empty = emptyDashboard(config, { needsSetup: true })
    updateStatusBar(orca, empty)
    return empty
  }

  const jobFields =
    'name,fullName,url,color,buildable,inQueue,healthReport[score],lastBuild[number,result,building,timestamp,duration,estimatedDuration,url,displayName,actions[parameters[name,value]]]'
  const tree = `jobs[${jobFields},jobs[${jobFields},jobs[${jobFields}]]]`
  const jobsEndpoint = config.viewName
    ? `/view/${encodeURIComponent(config.viewName)}/api/json?tree=${encodeURIComponent(tree)}`
    : `/api/json?tree=${encodeURIComponent(tree)}`

  const startedAt = Date.now()

  try {
    const [jobsRes, queueRes, computerRes, favorites] = await Promise.all([
      jenkinsJson<{ jobs?: RawJenkinsJob[] }>(config, jobsEndpoint, signal),
      jenkinsJson<{ items?: RawJenkinsQueueItem[] }>(
        config,
        '/queue/api/json?tree=items[id,why,stuck,blocked,buildable,inQueueSince,url,task[name,fullName,url,nextBuildNumber],executable[number]]',
        signal
      ).catch(() => ({ items: [] })),
      jenkinsJson<RawJenkinsComputerRes>(
        config,
        '/computer/api/json?tree=busyExecutors,totalExecutors,computer[displayName,executors[currentExecutable[url,fullDisplayName,number,timestamp,estimatedDuration,actions[parameters[name,value]]]],oneOffExecutors[currentExecutable[url,fullDisplayName,number,timestamp,estimatedDuration,actions[parameters[name,value]]]]]',
        signal
      ).catch(() => ({ busyExecutors: 0, totalExecutors: 0, computer: [] })),
      readFavorites(orca)
    ])

    const jobs = flattenJobs(jobsRes.jobs ?? [], favorites)
    // Sort: favorites first, then building, then failed, then unstable, then alphabetical
    const statusWeight: Record<JenkinsJobStatus, number> = {
      building: 0,
      failed: 1,
      unstable: 2,
      aborted: 3,
      success: 4,
      not_built: 5,
      disabled: 6
    }
    jobs.sort((a, b) => {
      if (Boolean(a.isFavorite) !== Boolean(b.isFavorite)) return a.isFavorite ? -1 : 1
      const wa = statusWeight[a.status] ?? 9
      const wb = statusWeight[b.status] ?? 9
      if (wa !== wb) return wa - wb
      return a.fullName.localeCompare(b.fullName)
    })

    await attachLastSuccessfulBuilds(config, jobs, signal)

    const queue: JenkinsQueueItem[] = (queueRes.items ?? []).map((item) => {
      const rawBuildNum = item.executable?.number ?? item.task?.nextBuildNumber
      const buildNumber = typeof rawBuildNum === 'number' && rawBuildNum > 0 ? rawBuildNum : null
      return {
        id: Number(item.id ?? 0),
        jobName: String(item.task?.fullName ?? item.task?.name ?? 'Unknown Job'),
        ...(buildNumber !== null ? { buildNumber } : {}),
        why: String(item.why ?? ''),
        stuck: Boolean(item.stuck),
        blocked: Boolean(item.blocked),
        buildable: Boolean(item.buildable),
        inQueueSince: Number(item.inQueueSince ?? 0),
        ...(item.url ? { url: String(item.url) } : {})
      }
    })

    const activeBuilds = extractActiveBuilds(computerRes)
    const executors: JenkinsExecutorSummary = {
      busy: Number(computerRes.busyExecutors ?? 0),
      total: Number(computerRes.totalExecutors ?? 0)
    }

    const counts = computeCounts(jobs, queue)
    if (activeBuilds.length > counts.building) {
      counts.building = activeBuilds.length
    }

    const data: JenkinsDashboardData = cleanJson({
      jobs,
      queue,
      activeBuilds,
      executors,
      counts,
      fetchedAt: Date.now(),
      fromCache: false,
      needsSetup: false,
      config: summarizeConfig(config),
      currentVersion: CURRENT_VERSION
    })

    await orca.storage.set(CACHE_KEY, data as unknown as JsonValue)
    await notifyStatusTransitions(orca, jobs)
    updateStatusBar(orca, data)
    void startedAt
    return data
  } catch (err) {
    const message = errorMessage(err)
    orca.log(`Jenkins fetchDashboard failed: ${message}`)

    const cached = (await orca.storage.get(CACHE_KEY)) as JenkinsDashboardData | null
    if (cached && Array.isArray(cached.jobs)) {
      const fallback = cleanJson({
        ...cached,
        fromCache: true,
        needsSetup: false,
        config: summarizeConfig(config),
        error: message,
        currentVersion: CURRENT_VERSION
      })
      updateStatusBar(orca, fallback)
      return fallback
    }

    const failedData = emptyDashboard(config, { needsSetup: false, error: message })
    updateStatusBar(orca, failedData)
    return failedData
  }
}

async function refreshAndBroadcast(orca: OrcaWorkerApi): Promise<JenkinsDashboardData> {
  activeAbort?.abort()
  activeAbort = new AbortController()
  const data = await fetchDashboard(orca, activeAbort.signal)
  orca.panels.post('jenkins.refreshed', data)
  return data
}

function restartPolling(orca: OrcaWorkerApi, pollIntervalSec: number): void {
  const clamped = clampPollInterval(pollIntervalSec)
  if (pollTimer && currentPollSec === clamped) return
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  currentPollSec = clamped
  pollTimer = setInterval(() => {
    void (async () => {
      const cfg = await readConfig(orca)
      if (!isConfigured(cfg)) return
      await refreshAndBroadcast(orca)
    })()
  }, clamped * 1000)
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  isDeactivated = false
  const initialConfig = await readConfig(orca)
  currentPollSec = initialConfig.pollIntervalSec

  disposables.push(
    orca.commands.register('jenkins.refresh', async () => {
      await refreshAndBroadcast(orca)
    })
  )

  disposables.push(
    orca.settings.onDidChange(async () => {
      if (suppressSettingsReload) return
      const cfg = await readConfig(orca)
      restartPolling(orca, cfg.pollIntervalSec)
      await refreshAndBroadcast(orca)
    })
  )

  orca.panels.handle('jenkins.dashboard', async (input, { signal }) => {
    if (!input?.force) {
      const config = await readConfig(orca)
      if (!isConfigured(config)) {
        return emptyDashboard(config, { needsSetup: true })
      }
      const cached = (await orca.storage.get(CACHE_KEY)) as JenkinsDashboardData | null
      if (cached && Array.isArray(cached.jobs)) {
        if (Date.now() - cached.fetchedAt > 15_000) {
          scheduleTimeout(() => {
            void refreshAndBroadcast(orca)
          }, 50)
        }
        return cleanJson({
          ...cached,
          activeBuilds: Array.isArray(cached.activeBuilds) ? cached.activeBuilds : [],
          fromCache: Date.now() - cached.fetchedAt > 15_000,
          config: summarizeConfig(config),
          currentVersion: CURRENT_VERSION
        })
      }
    }
    const data = await fetchDashboard(orca, signal)
    return data
  })

  orca.panels.handle('jenkins.saveConfig', async (input, { signal }) => {
    const jenkinsUrl = normalizeUrl(input.jenkinsUrl)
    const username = input.username.trim()
    const existing = await readConfig(orca)
    const apiToken = (input.apiToken ?? '').trim() || existing.apiToken
    const pollIntervalSec = clampPollInterval(input.pollIntervalSec ?? existing.pollIntervalSec)
    const viewName = (input.viewName ?? existing.viewName).trim()
    const listParameters =
      input.listParameters !== undefined
        ? parseListParameters(input.listParameters)
        : existing.listParameters
    const listParametersText = listParameters.join(', ')
    const dashboardParameters =
      input.dashboardParameters !== undefined
        ? parseListParameters(input.dashboardParameters)
        : existing.dashboardParameters
    const dashboardParametersText = dashboardParameters.join(', ')

    if (!jenkinsUrl || !username || !apiToken) {
      return cleanJson({
        ok: false,
        error: 'Jenkins URL, Username, and API Token are required.'
      })
    }

    const candidate: JenkinsConfig = {
      jenkinsUrl,
      username,
      apiToken,
      pollIntervalSec,
      viewName,
      listParameters,
      dashboardParameters
    }

    try {
      orca.log(`Jenkins saveConfig: verifying ${jenkinsUrl} as ${username}`)
      const me = await jenkinsJson<{ fullName?: string; id?: string }>(
        candidate,
        '/me/api/json?tree=id,fullName',
        signal
      )
      orca.log(`Jenkins saveConfig: authenticated as ${me.fullName || me.id || username}`)

      let secretsSaved = false
      try {
        if (orca.secrets) {
          await orca.secrets.set(SECRET_TOKEN_KEY, apiToken)
          secretsSaved = true
        }
      } catch {
        // OS keyring may be unavailable in headless or test environments.
      }

      try {
        await orca.storage.set(CONFIG_STORAGE_KEY, {
          jenkinsUrl,
          username,
          pollIntervalSec,
          viewName,
          listParameters: listParametersText,
          dashboardParameters: dashboardParametersText,
          ...(secretsSaved ? {} : { apiToken })
        })
      } catch {
        // Storage persistence is best-effort.
      }

      suppressSettingsReload = true
      try {
        await Promise.all([
          orca.settings.set('jenkinsUrl', jenkinsUrl),
          orca.settings.set('username', username),
          orca.settings.set('apiToken', ''),
          orca.settings.set('pollIntervalSec', pollIntervalSec),
          orca.settings.set('viewName', viewName),
          orca.settings.set('listParameters', listParametersText),
          orca.settings.set('dashboardParameters', dashboardParametersText)
        ])
      } catch {
        // Optional in mock environments.
      } finally {
        suppressSettingsReload = false
      }

      hasCompletedInitialPoll = false
      previousBuildStates.clear()
      restartPolling(orca, pollIntervalSec)

      const dashboard = await fetchDashboard(orca, signal)

      return cleanJson({
        ok: true,
        userDisplayName: me.fullName || me.id || username,
        dashboard
      })
    } catch (err) {
      const msg = errorMessage(err)
      orca.log(`Jenkins saveConfig failed: ${msg}`)
      return cleanJson({
        ok: false,
        error: msg
      })
    }
  })

  orca.panels.handle('jenkins.clearConfig', async () => {
    suppressSettingsReload = true
    try {
      try {
        await orca.secrets?.delete(SECRET_TOKEN_KEY)
      } catch {
        // Optional in mock environments
      }
      try {
        await orca.storage?.delete(CONFIG_STORAGE_KEY)
        await orca.storage?.delete(CACHE_KEY)
      } catch {
        // Optional in mock environments
      }
      try {
        await orca.settings?.set('jenkinsUrl', '')
        await orca.settings?.set('username', '')
        await orca.settings?.set('apiToken', '')
        await orca.settings?.set('viewName', '')
        await orca.settings?.set('listParameters', '')
        await orca.settings?.set('dashboardParameters', '')
      } catch {
        // Optional in mock environments
      }
    } finally {
      suppressSettingsReload = false
    }
    hasCompletedInitialPoll = false
    previousBuildStates.clear()
    const cfg = await readConfig(orca)
    const dashboard = emptyDashboard(cfg, { needsSetup: true })
    updateStatusBar(orca, dashboard)
    orca.panels.post('jenkins.refreshed', dashboard)
    return cleanJson({ ok: true, dashboard })
  })

  orca.panels.handle('jenkins.jobDetail', async ({ fullName }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    if (!isConfigured(config) || !path) {
      return cleanJson({
        job: {
          fullName,
          name: fullName,
          color: 'notbuilt',
          status: 'not_built' as JenkinsJobStatus,
          building: false,
          url: '',
          buildable: false,
          inQueue: false
        },
        builds: [],
        parameters: [],
        error: 'Jenkins is not configured.'
      } satisfies JenkinsJobDetail)
    }

    try {
      const tree =
        'name,fullName,url,color,buildable,inQueue,healthReport[score],property[parameterDefinitions[_class,name,type,description,defaultParameterValue[value],choices]],builds[number,result,building,timestamp,duration,estimatedDuration,url,displayName,actions[causes[shortDescription],parameters[name,value]]]{0,20}'
      const raw = await jenkinsJson<
        RawJenkinsJob & {
          property?: Array<{ parameterDefinitions?: RawJenkinsParameterDef[] }>
          builds?: RawJenkinsBuild[]
        }
      >(config, `${path}/api/json?tree=${encodeURIComponent(tree)}`, signal)

      const favorites = await readFavorites(orca)
      const builds = (raw.builds ?? []).map(normalizeBuild)
      const lastBuild = builds[0] ?? null
      const building = Boolean(lastBuild?.building || (raw.color ?? '').endsWith('_anime'))
      const slashIdx = fullName.lastIndexOf('/')
      const folder = slashIdx > 0 ? fullName.slice(0, slashIdx) : undefined

      const job: JenkinsJob = {
        fullName: raw.fullName || fullName,
        name: raw.name || fullName,
        ...(folder ? { folder } : {}),
        color: String(raw.color ?? 'notbuilt'),
        status: mapJobStatus(raw.color, building),
        building,
        url: String(raw.url ?? ''),
        buildable: raw.buildable !== false,
        inQueue: Boolean(raw.inQueue),
        lastBuild,
        healthScore:
          Array.isArray(raw.healthReport) && typeof raw.healthReport[0]?.score === 'number'
            ? raw.healthReport[0].score
            : null,
        isFavorite: favorites.has(raw.fullName || fullName)
      }

      const parameters: JenkinsParameterDef[] = []
      for (const prop of raw.property ?? []) {
        for (const p of prop?.parameterDefinitions ?? []) {
          if (!p?.name) continue
          const defVal = p.defaultParameterValue?.value
          const className = typeof p._class === 'string' ? p._class : undefined
          const recentValues = collectRecentValues(builds, p.name)
          parameters.push({
            name: p.name,
            type: String(p.type ?? 'StringParameterDefinition'),
            ...(className ? { className } : {}),
            ...(isGitParameter(className, p.type)
              ? { choiceSource: 'git' as const }
              : isActiveChoicesParameter(className)
                ? { choiceSource: 'activeChoices' as const }
                : {}),
            ...(recentValues.length > 0 ? { recentValues } : {}),
            ...(typeof defVal === 'string' || typeof defVal === 'boolean'
              ? { defaultValue: defVal }
              : defVal !== undefined && defVal !== null
                ? { defaultValue: String(defVal) }
                : {}),
            ...(Array.isArray(p.choices) ? { choices: p.choices.map(String) } : {}),
            ...(typeof p.description === 'string' && p.description ? { description: p.description } : {})
          })
        }
      }

      return cleanJson({ job, builds, parameters })
    } catch (err) {
      return cleanJson({
        job: {
          fullName,
          name: fullName,
          color: 'notbuilt',
          status: 'not_built' as JenkinsJobStatus,
          building: false,
          url: '',
          buildable: false,
          inQueue: false
        },
        builds: [],
        parameters: [],
        error: errorMessage(err)
      })
    }
  })

  orca.panels.handle('jenkins.parameterChoices', async ({ fullName, name, className, source }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    if (!isConfigured(config) || !path) {
      return cleanJson({ choices: [], error: 'Jenkins is not configured.' })
    }
    try {
      if (source === 'activeChoices') {
        // GET on /build of a parameterized job only renders the form; it never starts a build.
        const res = await jenkinsFetch(config, `${path}/build?delay=0sec`, {
          signal,
          headers: { Accept: 'text/html' }
        })
        if (!res.ok) throw new Error(`Jenkins answered ${res.status} for the build form`)
        return cleanJson(parseBuildFormChoices(await res.text(), name))
      }
      const choices = await fetchGitParameterChoices(config, path, name, className, signal)
      return cleanJson({ choices })
    } catch (err) {
      orca.log(`Jenkins parameterChoices failed for ${fullName}/${name}: ${errorMessage(err)}`)
      return cleanJson({ choices: [], error: errorMessage(err) })
    }
  })

  orca.panels.handle('jenkins.buildDetail', async ({ fullName, buildNumber }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    const emptyBuild: JenkinsBuildSummary = {
      number: buildNumber,
      result: null,
      building: false,
      timestamp: 0,
      duration: 0,
      url: ''
    }
    if (!isConfigured(config) || !path) {
      return cleanJson({
        fullName,
        build: emptyBuild,
        causes: [],
        revisions: [],
        changes: [],
        artifacts: [],
        error: 'Jenkins is not configured.'
      } satisfies JenkinsBuildDetail)
    }

    try {
      const changeItems = 'items[commitId,msg,author[fullName],timestamp]'
      const tree = [
        'number,result,building,timestamp,duration,estimatedDuration,url,displayName,description,builtOn',
        'actions[causes[shortDescription],parameters[name,value],lastBuiltRevision[SHA1,branch[name]],remoteUrls,failCount,skipCount,totalCount]',
        `changeSets[${changeItems}]`,
        `changeSet[${changeItems}]`,
        'artifacts[fileName,relativePath]'
      ].join(',')
      const [raw, stages] = await Promise.all([
        jenkinsJson<RawJenkinsBuildDetail>(
          config,
          `${path}/${buildNumber}/api/json?tree=${encodeURIComponent(tree)}`,
          signal
        ),
        fetchStages(config, path, buildNumber, signal)
      ])
      return cleanJson(normalizeBuildDetail(fullName, raw, stages))
    } catch (err) {
      return cleanJson({
        fullName,
        build: emptyBuild,
        causes: [],
        revisions: [],
        changes: [],
        artifacts: [],
        error: errorMessage(err)
      } satisfies JenkinsBuildDetail)
    }
  })

  orca.panels.handle('jenkins.consoleLog', async ({ fullName, buildNumber, start }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    const buildSegment = buildNumber && buildNumber > 0 ? String(buildNumber) : 'lastBuild'
    const startOffset = typeof start === 'number' && start >= 0 ? start : 0

    try {
      const [logRes, metaRes] = await Promise.all([
        jenkinsFetch(
          config,
          `${path}/${buildSegment}/logText/progressiveText?start=${startOffset}`,
          { signal }
        ),
        jenkinsJson<{ number?: number; building?: boolean; result?: string | null }>(
          config,
          `${path}/${buildSegment}/api/json?tree=number,building,result`,
          signal
        ).catch(() => ({ number: buildNumber ?? 0, building: false, result: null }))
      ])

      if (!logRes.ok) {
        throw new Error(`Failed to fetch console log (${logRes.status})`)
      }

      const tail = await readResponseTail(logRes, CONSOLE_TAIL_BYTES)
      const text = cleanConsoleText(tail.text)
      const textSizeHeader = logRes.headers.get('X-Text-Size')
      const moreDataHeader = logRes.headers.get('X-More-Data')
      const fallbackSize = startOffset + tail.totalBytes
      const textSize = textSizeHeader ? parseInt(textSizeHeader, 10) || fallbackSize : fallbackSize
      const hasMore = moreDataHeader === 'true'

      return cleanJson({
        fullName,
        buildNumber: Number(metaRes.number ?? buildNumber ?? 0),
        text,
        hasMore,
        textSize,
        ...(tail.omittedBytes > 0 ? { omittedBytes: tail.omittedBytes } : {}),
        building: Boolean(metaRes.building || hasMore),
        result: metaRes.result ?? null
      } satisfies JenkinsConsoleLog)
    } catch (err) {
      return cleanJson({
        fullName,
        buildNumber: buildNumber ?? 0,
        text: '',
        hasMore: false,
        textSize: startOffset,
        building: false,
        result: null,
        error: errorMessage(err)
      })
    }
  })

  orca.panels.handle('jenkins.triggerBuild', async ({ fullName, parameters }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    try {
      const crumbHeaders = await fetchCrumb(config, signal)
      const hasParams = parameters && Object.keys(parameters).length > 0
      const endpoint = hasParams ? `${path}/buildWithParameters` : `${path}/build`
      const body = hasParams
        ? new URLSearchParams(
            Object.entries(parameters).map(([k, v]) => [k, String(v)])
          ).toString()
        : undefined

      const res = await jenkinsFetch(config, endpoint, {
        method: 'POST',
        headers: {
          ...crumbHeaders,
          ...(hasParams ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
        },
        body,
        signal
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`Trigger build failed (${res.status}): ${text.slice(0, 140) || res.statusText}`)
      }

      const queueUrl = res.headers.get('Location') ?? undefined
      if (orca.host.has('notifications.show')) {
        try {
          await orca.host.call('notifications.show', {
            title: 'Jenkins Build Triggered',
            body: fullName
          })
        } catch {
          // Optional notification
        }
      }
      scheduleTimeout(() => {
        void refreshAndBroadcast(orca)
      }, 1500)

      return cleanJson({ ok: true, ...(queueUrl ? { queueUrl } : {}) })
    } catch (err) {
      return cleanJson({ ok: false, error: errorMessage(err) })
    }
  })

  orca.panels.handle('jenkins.stopBuild', async ({ fullName, buildNumber }, { signal }) => {
    const config = await readConfig(orca)
    const path = jobApiPath(fullName)
    try {
      const crumbHeaders = await fetchCrumb(config, signal)
      const res = await jenkinsFetch(config, `${path}/${buildNumber}/stop`, {
        method: 'POST',
        headers: crumbHeaders,
        signal
      })
      if (!res.ok && res.status !== 302) {
        throw new Error(`Stop build failed (${res.status})`)
      }
      scheduleTimeout(() => {
        void refreshAndBroadcast(orca)
      }, 1000)
      return cleanJson({ ok: true })
    } catch (err) {
      return cleanJson({ ok: false, error: errorMessage(err) })
    }
  })

  orca.panels.handle('jenkins.cancelQueue', async ({ id }, { signal }) => {
    const config = await readConfig(orca)
    try {
      const crumbHeaders = await fetchCrumb(config, signal)
      const res = await jenkinsFetch(config, `/queue/cancelItem?id=${encodeURIComponent(String(id))}`, {
        method: 'POST',
        headers: crumbHeaders,
        signal
      })
      if (!res.ok && res.status !== 204 && res.status !== 302) {
        throw new Error(`Cancel queue failed (${res.status})`)
      }
      const dashboard = await fetchDashboard(orca, signal)
      orca.panels.post('jenkins.refreshed', dashboard)
      return cleanJson({ ok: true })
    } catch (err) {
      return cleanJson({ ok: false, error: errorMessage(err) })
    }
  })

  orca.panels.handle('jenkins.toggleFavorite', async ({ fullName }) => {
    const favorites = await readFavorites(orca)
    if (favorites.has(fullName)) {
      favorites.delete(fullName)
    } else {
      favorites.add(fullName)
    }
    const list = Array.from(favorites)
    await orca.storage.set(FAVORITES_STORAGE_KEY, list)
    const dashboard = await fetchDashboard(orca)
    orca.panels.post('jenkins.refreshed', dashboard)
    return cleanJson({ ok: true, favorites: list })
  })

  startupTimer = scheduleTimeout(() => {
    void refreshAndBroadcast(orca)
  }, 500)

  restartPolling(orca, initialConfig.pollIntervalSec)
}

export async function deactivate(): Promise<void> {
  isDeactivated = true
  if (startupTimer) {
    clearTimeout(startupTimer)
    startupTimer = null
  }
  for (const t of pendingTimers) {
    clearTimeout(t)
  }
  pendingTimers.clear()
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  activeAbort?.abort()
  activeAbort = null
  for (const d of disposables) {
    d.dispose()
  }
  disposables.length = 0
}
