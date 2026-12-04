import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Image,
  Input,
  KeyValue,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext,
  type ReadonlyAtom,
  type Tone
} from 'orca'
import type {
  JenkinsActiveBuild,
  JenkinsBuildDetail,
  JenkinsBuildSummary,
  JenkinsConsoleLog,
  JenkinsDashboardData,
  JenkinsJob,
  JenkinsJobDetail,
  JenkinsJobStatus,
  JenkinsParameterDef,
  JenkinsQueueItem
} from './protocol'
import './protocol'

type FeedbackState = {
  tone: Tone
  title: string
  message: string
} | null

type MainTab = 'dashboard' | 'builds' | 'queue' | 'jobs'
type StatusFilter = 'all' | 'building' | 'failed' | 'success' | 'favorites'

const dashboardAtom = atom<JenkinsDashboardData | null>(null)
const loadingAtom = atom<boolean>(true)
const mainTabAtom = atom<MainTab>('defaultViewTab', 'builds', { persist: 'plugin' })
const statusFilterAtom = atom<StatusFilter>('statusFilter', 'all', { persist: 'plugin' })
const currentFolderAtom = atom<string>('')
const searchAtom = atom<string>('')
const visibleLimitAtom = atom<number>(40)
const busyActionAtom = atom<string | null>(null)
const feedbackAtom = atom<FeedbackState>(null)

const showSettingsAtom = atom<boolean>(false)
const configUrlAtom = atom<string>('')
const configUserAtom = atom<string>('')
const configTokenAtom = atom<string>('')
const configPollAtom = atom<string>('30')
const configViewAtom = atom<string>('')
const configListParamsAtom = atom<string>('')
const configDashboardParamsAtom = atom<string>('')

const selectedJobAtom = atom<JenkinsJob | null>(null)
const jobDetailAtom = atom<JenkinsJobDetail | null>(null)
const detailLoadingAtom = atom<boolean>(false)

const selectedBuildAtom = atom<number | null>(null)
const buildDetailAtom = atom<JenkinsBuildDetail | null>(null)
const buildDetailLoadingAtom = atom<boolean>(false)

type ParamChoicesState = {
  loading: boolean
  choices: string[]
  multiple?: boolean
  error?: string
}

const showParamsFormAtom = atom<boolean>(false)
const paramValuesAtom = atom<Record<string, string | boolean>>({})
const paramChoicesAtom = atom<Record<string, ParamChoicesState>>({})

const consoleLogAtom = atom<JenkinsConsoleLog | null>(null)
const consoleLoadingAtom = atom<boolean>(false)

const autoRefreshAtom = atom<boolean>('autoRefresh', true, { persist: 'plugin' })
const CONSOLE_REFRESH_MS = 3000
const BUILD_REFRESH_MS = 5000
const JOB_REFRESH_MS = 10000
const LATEST_OUTPUT_LINES = 40
let panelVisible: ReadonlyAtom<boolean> | null = null
let lastAutoRefreshAt = 0
let autoRefreshInFlight = false

// Large logs make the panel sluggish; the worker already limits what it sends.
const CONSOLE_DISPLAY_CHARS = 150_000

let activeSignal: AbortSignal | null = null

function isAborted(): boolean {
  return Boolean(activeSignal?.aborted)
}

/**
 * How a status pill is drawn. Orca's components can only fill a pill with the theme's accent
 * colour (a solid `accent` Button; green in the default theme), red (solid `danger`) or grey (any
 * other solid tone), always with light text. There is no filled orange or blue, so unstable and
 * disabled fall back to an orange tinted Box.
 */
type PillStyle =
  | { kind: 'solid'; tone: 'accent' | 'danger' | 'neutral' }
  | { kind: 'tint'; tone: 'warning' }
  | { kind: 'outline' }

function pillStyle(status: string): PillStyle {
  const s = status.toLowerCase()
  if (s === 'success') return { kind: 'solid', tone: 'accent' }
  if (s === 'failed' || s === 'failure') return { kind: 'solid', tone: 'danger' }
  if (s === 'aborted') return { kind: 'solid', tone: 'neutral' }
  if (s === 'building' || s === 'unstable' || s === 'disabled') return { kind: 'tint', tone: 'warning' }
  // Not built / pending: no result yet.
  return { kind: 'outline' }
}

function StatusPill({
  status,
  label
}: {
  status: JenkinsJobStatus | string | null | undefined
  label?: string
}) {
  const key = String(status ?? '')
  const style = pillStyle(key)
  const base = label ?? statusLabel(key)
  const text = key.toLowerCase() === 'building' ? `⟳ ${base}` : base
  if (style.kind === 'tint') {
    // Same box as Orca's `xs` Button (24px high, 8px side padding, md radius, medium xs text),
    // so tinted and solid pills line up.
    return (
      <Box
        direction="row"
        align="center"
        shrink={false}
        height={24}
        paddingX="sm"
        radius="md"
        border={style.tone}
        background={style.tone}
      >
        <Text size="xs" weight="medium" tone={style.tone}>
          {text}
        </Text>
      </Box>
    )
  }
  return (
    <Button
      size="xs"
      variant={style.kind === 'solid' ? 'solid' : 'outline'}
      tone={style.kind === 'solid' ? style.tone : 'neutral'}
    >
      {text}
    </Button>
  )
}

/** A build's state for `StatusPill`: building, or its Jenkins result. */
function buildStatus(b: { building: boolean; result: string | null }): string {
  return b.building ? 'building' : (b.result ?? 'not_built')
}

function statusLabel(status: JenkinsJobStatus | string | null | undefined): string {
  const s = String(status ?? '').toLowerCase()
  if (s === 'building') return 'Building'
  if (s === 'success') return 'Success'
  if (s === 'failed' || s === 'failure') return 'Failed'
  if (s === 'unstable') return 'Unstable'
  if (s === 'aborted') return 'Aborted'
  if (s === 'disabled') return 'Disabled'
  if (s === 'not_built') return 'Not Built'
  return s ? s.toUpperCase() : 'Unknown'
}

function formatDuration(ms: number | undefined): string {
  if (!ms || ms <= 0) return '0s'
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
}

function formatRelativeTime(ts: number | undefined): string {
  if (!ts || ts <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return 'just now'
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.floor(hr / 24)
  return `${day}d ago`
}

function buildProgressPercent(build: JenkinsBuildSummary | null | undefined): number {
  if (!build || !build.building || !build.estimatedDuration || build.estimatedDuration <= 0) {
    return 0
  }
  const elapsed = Math.max(0, Date.now() - build.timestamp)
  return Math.min(95, Math.max(5, Math.round((elapsed / build.estimatedDuration) * 100)))
}

function populateSettingsForm(data: JenkinsDashboardData | null): void {
  const cfg = data?.config
  set(configUrlAtom, cfg?.jenkinsUrl ?? '')
  set(configUserAtom, cfg?.username ?? '')
  set(configTokenAtom, '')
  set(configPollAtom, String(cfg?.pollIntervalSec ?? 30))
  set(configViewAtom, cfg?.viewName ?? '')
  set(configListParamsAtom, (cfg?.listParameters ?? []).join(', '))
  set(configDashboardParamsAtom, (cfg?.dashboardParameters ?? []).join(', '))
}

/** Non-empty parameters, limited to the configured names in their order (all when none are set). */
function selectParameters(
  params: Record<string, string> | undefined,
  only: readonly string[] | undefined
): Array<{ name: string; value: string }> {
  if (!params) return []
  const names = only && only.length > 0 ? only : Object.keys(params)
  return names
    .filter((n) => typeof params[n] === 'string' && params[n].trim().length > 0)
    .map((n) => ({ name: n, value: params[n] ?? '' }))
}

/** Collapsed by default so build lists stay compact; opens into one parameter per row. */
function ParamsLine({ params }: { params: Record<string, string> | undefined }) {
  const only = read(dashboardAtom)?.config?.listParameters
  const entries = selectParameters(params, only)
  if (entries.length === 0) return null
  return (
    <Collapsible title={`Parameters (${entries.length})`}>
      <KeyValue
        label="Build parameters"
        items={entries.map((e) => ({ label: e.name, value: e.value, code: true }))}
      />
    </Collapsible>
  )
}

/** Jenkins build URLs end with a slash; the job URL plus number is the fallback. */
function buildUrl(job: JenkinsJob, build: { number: number; url?: string }): string {
  if (build.url) return build.url.endsWith('/') ? build.url : `${build.url}/`
  if (!job.url) return ''
  const base = job.url.endsWith('/') ? job.url : `${job.url}/`
  return `${base}${build.number}/`
}

function OpenInJenkinsButton({ url, label }: { url: string; label?: string }) {
  if (!url) return null
  return (
    <IconButton
      icon="open-external"
      label={label ?? 'Open in Jenkins'}
      size="xs"
      variant="ghost"
      onPress={() => void shell.openExternal(url)}
    />
  )
}

async function loadDashboard(force = false): Promise<void> {
  if (isAborted()) return
  set(loadingAtom, true)
  try {
    const prevData = read(dashboardAtom)
    const data = await plugin.request('jenkins.dashboard', { force })
    if (isAborted()) return
    set(dashboardAtom, data)
    if (data.needsSetup && prevData === null) {
      populateSettingsForm(data)
    }
  } catch (err) {
    if (isAborted()) return
    set(feedbackAtom, {
      tone: 'danger',
      title: 'Failed to load Jenkins',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    if (!isAborted()) {
      set(loadingAtom, false)
    }
  }
}

function isVersionParamName(name: string): boolean {
  const n = name.trim()
  return /^(.*[_-])?(version|ver|tag|release)$/i.test(n) || /version/i.test(n)
}

function incrementVersion(version: string): string {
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

async function openJobDetail(job: JenkinsJob): Promise<void> {
  set(selectedJobAtom, job)
  set(consoleLogAtom, null)
  set(selectedBuildAtom, null)
  set(buildDetailAtom, null)
  set(showParamsFormAtom, false)
  set(paramChoicesAtom, {})
  set(detailLoadingAtom, true)
  try {
    const detail = await plugin.request('jenkins.jobDetail', { fullName: job.fullName })
    if (isAborted()) return
    set(jobDetailAtom, detail)

    const initialParams: Record<string, string | boolean> = {}
    for (const p of detail.parameters) {
      if (p.type.includes('Boolean')) {
        initialParams[p.name] = Boolean(p.defaultValue)
      } else if (
        !p.type.includes('Choice') &&
        !p.type.includes('Password') &&
        isVersionParamName(p.name)
      ) {
        let prevVal: string | undefined
        for (const b of detail.builds) {
          const val = b.parameters?.[p.name]
          if (typeof val === 'string' && val.trim().length > 0) {
            prevVal = val.trim()
            break
          }
        }
        if (!prevVal && p.defaultValue !== undefined) {
          prevVal = String(p.defaultValue).trim()
        }
        initialParams[p.name] = prevVal ? incrementVersion(prevVal) : ''
      } else if (p.defaultValue !== undefined) {
        initialParams[p.name] = String(p.defaultValue)
      } else if (p.choices && p.choices.length > 0) {
        initialParams[p.name] = p.choices[0] ?? ''
      } else {
        initialParams[p.name] = ''
      }
    }
    set(paramValuesAtom, initialParams)
  } catch (err) {
    if (isAborted()) return
    set(feedbackAtom, {
      tone: 'danger',
      title: 'Failed to load job details',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    if (!isAborted()) {
      set(detailLoadingAtom, false)
    }
  }
}

/** Job detail is the page under build detail and console; load it when we jumped past it. */
function ensureJobDetailLoaded(job: JenkinsJob): void {
  const detail = read(jobDetailAtom)
  if ((!detail || detail.job.fullName !== job.fullName) && !read(detailLoadingAtom)) {
    void openJobDetail(job)
  }
}

async function openBuildDetail(job: JenkinsJob, buildNumber: number): Promise<void> {
  const detail = read(jobDetailAtom)
  if (detail && detail.job.fullName !== job.fullName) {
    set(jobDetailAtom, null)
  }
  set(selectedJobAtom, job)
  set(consoleLogAtom, null)
  set(selectedBuildAtom, buildNumber)
  set(buildDetailAtom, null)
  set(buildDetailLoadingAtom, true)
  try {
    const res = await plugin.request('jenkins.buildDetail', { fullName: job.fullName, buildNumber })
    if (isAborted()) return
    if (read(selectedBuildAtom) === buildNumber) set(buildDetailAtom, res)
  } catch (err) {
    if (isAborted()) return
    set(feedbackAtom, {
      tone: 'danger',
      title: 'Failed to load build details',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    if (!isAborted()) set(buildDetailLoadingAtom, false)
  }
}

async function loadParamChoices(fullName: string, params: JenkinsParameterDef[]): Promise<void> {
  const dynamic = params.filter((p) => p.choiceSource)
  if (dynamic.length === 0) return
  const loading: Record<string, ParamChoicesState> = { ...read(paramChoicesAtom) }
  for (const p of dynamic) loading[p.name] = { loading: true, choices: [] }
  set(paramChoicesAtom, loading)

  await Promise.all(
    dynamic.map(async (p) => {
      let next: ParamChoicesState
      let preselected: string[] = []
      try {
        const res = await plugin.request('jenkins.parameterChoices', {
          fullName,
          name: p.name,
          source: p.choiceSource ?? 'git',
          ...(p.className ? { className: p.className } : {})
        })
        next = {
          loading: false,
          choices: res.choices,
          ...(res.multiple ? { multiple: true } : {}),
          ...(res.error ? { error: res.error } : {})
        }
        preselected = res.selected ?? []
      } catch (err) {
        next = { loading: false, choices: [], error: err instanceof Error ? err.message : String(err) }
      }
      if (isAborted()) return
      set(paramChoicesAtom, { ...read(paramChoicesAtom), [p.name]: next })
      // Fill an empty field with what Jenkins preselects, or the first choice of a single select.
      const values = read(paramValuesAtom)
      if (next.choices.length > 0 && !String(values[p.name] ?? '').trim()) {
        const initial = next.multiple
          ? preselected.join(',')
          : (preselected[0] ?? next.choices[0] ?? '')
        set(paramValuesAtom, { ...values, [p.name]: initial })
      }
    })
  )
}

function showParamsForm(fullName: string, params: JenkinsParameterDef[]): void {
  set(showParamsFormAtom, true)
  const choices = read(paramChoicesAtom)
  const missing = params.filter((p) => p.choiceSource && !choices[p.name])
  if (missing.length > 0) void loadParamChoices(fullName, missing)
}

/** Opens "Build with Parameters" prefilled with the parameters of an earlier build. */
async function openRebuild(job: JenkinsJob, build: JenkinsBuildSummary): Promise<void> {
  await openJobDetail(job)
  if (isAborted()) return
  const detail = read(jobDetailAtom)
  if (!detail || detail.parameters.length === 0) return
  const values = { ...read(paramValuesAtom) }
  for (const p of detail.parameters) {
    const previous = build.parameters?.[p.name]
    if (previous === undefined || p.type.includes('Password')) continue
    values[p.name] = p.type.includes('Boolean') ? previous === 'true' : previous
  }
  set(paramValuesAtom, values)
  showParamsForm(detail.job.fullName, detail.parameters)
}

async function openConsoleLog(fullName: string, buildNumber: number): Promise<void> {
  set(consoleLoadingAtom, true)
  try {
    const log = await plugin.request('jenkins.consoleLog', {
      fullName,
      buildNumber,
      start: 0
    })
    if (isAborted()) return
    set(consoleLogAtom, log)
  } catch (err) {
    if (isAborted()) return
    set(feedbackAtom, {
      tone: 'danger',
      title: 'Failed to load console log',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    if (!isAborted()) {
      set(consoleLoadingAtom, false)
    }
  }
}

/** Fetches only what was written since `log.textSize` and appends it. */
async function appendConsoleLog(fullName: string, log: JenkinsConsoleLog): Promise<void> {
  const next = await plugin.request('jenkins.consoleLog', {
    fullName,
    buildNumber: log.buildNumber,
    start: log.textSize
  })
  const current = read(consoleLogAtom)
  // The person may have navigated away or reloaded while the request ran.
  if (isAborted() || !current || current.fullName !== fullName || current.buildNumber !== log.buildNumber) {
    return
  }
  if (next.error) {
    set(consoleLogAtom, { ...current, error: next.error })
    return
  }
  // A gap (the new part alone was too large) cannot be stitched; show the fresh tail instead.
  let text = next.omittedBytes ? next.text : current.text + next.text
  // Only used to tell the person that the start is missing; characters approximate bytes.
  let omittedBytes = next.omittedBytes
    ? log.textSize + next.omittedBytes
    : current.omittedBytes ?? 0
  if (text.length > CONSOLE_DISPLAY_CHARS) {
    omittedBytes += text.length - CONSOLE_DISPLAY_CHARS
    text = text.slice(text.length - CONSOLE_DISPLAY_CHARS)
  }
  set(consoleLogAtom, {
    ...next,
    text,
    ...(omittedBytes > 0 ? { omittedBytes } : {})
  })
}

/** Reloads the job detail without resetting the parameter form or navigation. */
async function refreshJobDetailSilently(job: JenkinsJob): Promise<void> {
  const detail = await plugin.request('jenkins.jobDetail', { fullName: job.fullName })
  if (isAborted() || detail.error) return
  const current = read(selectedJobAtom)
  if (current?.fullName === job.fullName) set(jobDetailAtom, detail)
}

async function refreshBuildDetailSilently(job: JenkinsJob, buildNumber: number): Promise<void> {
  const detail = await plugin.request('jenkins.buildDetail', { fullName: job.fullName, buildNumber })
  if (isAborted() || detail.error) return
  if (read(selectedJobAtom)?.fullName === job.fullName && read(selectedBuildAtom) === buildNumber) {
    set(buildDetailAtom, detail)
  }
}

/**
 * Runs every second; refreshes whatever is on screen while it is still changing: the console of
 * a running build, the detail of a running build, or a job with running or queued builds.
 */
function autoRefreshTick(): void {
  if (isAborted() || autoRefreshInFlight || !read(autoRefreshAtom)) return
  if (panelVisible && !read(panelVisible)) return
  const job = read(selectedJobAtom)
  if (!job || read(showSettingsAtom)) return

  let interval = 0
  let run: (() => Promise<void>) | null = null
  const log = read(consoleLogAtom)
  const buildNumber = read(selectedBuildAtom)
  if (log) {
    if (log.building && !read(consoleLoadingAtom)) {
      interval = CONSOLE_REFRESH_MS
      run = () => appendConsoleLog(job.fullName, log)
    }
  } else if (buildNumber !== null) {
    const detail = read(buildDetailAtom)
    if (detail?.build.building && !read(buildDetailLoadingAtom)) {
      interval = BUILD_REFRESH_MS
      run = () => refreshBuildDetailSilently(job, buildNumber)
    }
  } else {
    const detail = read(jobDetailAtom)
    const active =
      detail &&
      detail.job.fullName === job.fullName &&
      (detail.job.building || detail.job.inQueue || detail.builds.some((b) => b.building))
    if (active && !read(detailLoadingAtom)) {
      interval = JOB_REFRESH_MS
      run = () => refreshJobDetailSilently(job)
    }
  }

  if (!run || Date.now() - lastAutoRefreshAt < interval) return
  lastAutoRefreshAt = Date.now()
  autoRefreshInFlight = true
  run()
    .catch(() => {
      // A failed background refresh is retried on the next tick.
    })
    .finally(() => {
      autoRefreshInFlight = false
    })
}

/**
 * The worker polls the dashboard; when it reports a new or finished build for the job on screen,
 * reload that job's detail even if nothing there was running before (e.g. a build started in
 * Jenkins).
 */
function refreshJobDetailOnDashboardChange(data: JenkinsDashboardData): void {
  if (!read(autoRefreshAtom)) return
  const job = read(selectedJobAtom)
  const detail = read(jobDetailAtom)
  if (!job || !detail || read(selectedBuildAtom) !== null || read(consoleLogAtom)) return
  if (detail.job.fullName !== job.fullName || read(detailLoadingAtom)) return
  const fresh = data.jobs.find((j) => j.fullName === job.fullName)?.lastBuild
  const known = detail.builds[0]
  if (!fresh) return
  if (!known || fresh.number !== known.number || fresh.building !== known.building) {
    void refreshJobDetailSilently(job).catch(() => {})
  }
}

async function handleSaveConfig(): Promise<void> {
  const jenkinsUrl = read(configUrlAtom).trim()
  const username = read(configUserAtom).trim()
  const apiToken = read(configTokenAtom).trim()
  const pollIntervalSec = parseInt(read(configPollAtom).trim(), 10) || 30
  const viewName = read(configViewAtom).trim()
  const listParameters = read(configListParamsAtom).trim()
  const dashboardParameters = read(configDashboardParamsAtom).trim()

  set(busyActionAtom, 'saveConfig')
  try {
    const res = await plugin.request('jenkins.saveConfig', {
      jenkinsUrl,
      username,
      ...(apiToken ? { apiToken } : {}),
      pollIntervalSec,
      viewName,
      listParameters,
      dashboardParameters
    })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Connection Failed',
        message: res.error ?? 'Could not connect to Jenkins.'
      })
      return
    }
    if (res.dashboard) {
      set(dashboardAtom, res.dashboard)
    }
    set(showSettingsAtom, false)
    set(feedbackAtom, {
      tone: 'success',
      title: 'Connected to Jenkins',
      message: `Authenticated as ${res.userDisplayName ?? username}.`
    })
  } catch (err) {
    if (!isAborted()) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Error',
        message: err instanceof Error ? err.message : String(err)
      })
    }
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleClearConfig(): Promise<void> {
  set(busyActionAtom, 'clearConfig')
  try {
    const res = await plugin.request('jenkins.clearConfig', {})
    if (isAborted()) return
    set(dashboardAtom, res.dashboard)
    set(selectedJobAtom, null)
    set(jobDetailAtom, null)
    set(selectedBuildAtom, null)
    set(buildDetailAtom, null)
    set(consoleLogAtom, null)
    set(showSettingsAtom, false)
    populateSettingsForm(res.dashboard)
    set(feedbackAtom, {
      tone: 'neutral',
      title: 'Disconnected',
      message: 'Jenkins credentials cleared.'
    })
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleTriggerBuild(
  fullName: string,
  parameters?: Record<string, string | boolean>
): Promise<void> {
  set(busyActionAtom, `trigger:${fullName}`)
  try {
    const res = await plugin.request('jenkins.triggerBuild', {
      fullName,
      ...(parameters ? { parameters } : {})
    })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Trigger Failed',
        message: res.error ?? 'Could not trigger build.'
      })
      return
    }
    set(showParamsFormAtom, false)
    set(feedbackAtom, {
      tone: 'success',
      title: 'Build Triggered',
      message: `${fullName} added to build queue.`
    })
    const currentJob = read(selectedJobAtom)
    if (currentJob && currentJob.fullName === fullName) {
      setTimeout(() => {
        if (!isAborted()) void openJobDetail(currentJob)
      }, 1500)
    }
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleStopBuild(fullName: string, buildNumber: number): Promise<void> {
  set(busyActionAtom, `stop:${fullName}:${buildNumber}`)
  try {
    const res = await plugin.request('jenkins.stopBuild', { fullName, buildNumber })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Stop Failed',
        message: res.error ?? 'Could not stop build.'
      })
      return
    }
    set(feedbackAtom, {
      tone: 'warning',
      title: 'Stop Requested',
      message: `Requested stop for ${fullName} #${buildNumber}.`
    })
    const currentJob = read(selectedJobAtom)
    if (currentJob && currentJob.fullName === fullName) {
      setTimeout(() => {
        if (!isAborted()) void openJobDetail(currentJob)
      }, 1000)
    }
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleCancelQueue(id: number, jobName: string): Promise<void> {
  set(busyActionAtom, `cancelQueue:${id}`)
  try {
    const res = await plugin.request('jenkins.cancelQueue', { id })
    if (isAborted()) return
    if (!res.ok) {
      set(feedbackAtom, {
        tone: 'danger',
        title: 'Cancel Failed',
        message: res.error ?? 'Could not cancel queue item.'
      })
      return
    }
    set(feedbackAtom, {
      tone: 'neutral',
      title: 'Queue Cancelled',
      message: `Removed ${jobName} from queue.`
    })
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

async function handleToggleFavorite(fullName: string): Promise<void> {
  set(busyActionAtom, `fav:${fullName}`)
  try {
    await plugin.request('jenkins.toggleFavorite', { fullName })
  } finally {
    if (!isAborted()) set(busyActionAtom, null)
  }
}

function SettingsView({ data }: { data: JenkinsDashboardData | null }) {
  const url = read(configUrlAtom)
  const username = read(configUserAtom)
  const token = read(configTokenAtom)
  const pollSec = read(configPollAtom)
  const viewName = read(configViewAtom)
  const listParams = read(configListParamsAtom)
  const dashboardParams = read(configDashboardParamsAtom)
  const busy = read(busyActionAtom)
  const hasExistingToken = Boolean(data?.config?.hasToken)

  return (
    <Card>
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={3}>Jenkins Configuration</Heading>
          {!data?.needsSetup && (
            <Button size="xs" variant="ghost" onPress={() => set(showSettingsAtom, false)}>
              Cancel
            </Button>
          )}
        </Row>

        <Input
          label="Jenkins URL"
          placeholder="https://jenkins.example.com"
          value={url}
          onChange={(v) => set(configUrlAtom, v)}
        />

        <Input
          label="Username"
          placeholder="your-username"
          value={username}
          onChange={(v) => set(configUserAtom, v)}
        />

        <Input
          label="API Token"
          type="password"
          placeholder={
            hasExistingToken
              ? `Configured (${data?.config?.tokenPreview ?? '••••'}) — leave blank to keep`
              : 'Paste Jenkins API Token'
          }
          value={token}
          onChange={(v) => set(configTokenAtom, v)}
        />

        <Row gap="sm">
          <Box grow>
            <Input
              label="Poll Interval (sec)"
              placeholder="30"
              value={pollSec}
              onChange={(v) => set(configPollAtom, v)}
            />
          </Box>
          <Box grow>
            <Input
              label="View Filter (optional)"
              placeholder="All"
              value={viewName}
              onChange={(v) => set(configViewAtom, v)}
            />
          </Box>
        </Row>

        <Stack gap="xs">
          <Input
            label="Parameters shown in build lists (optional)"
            placeholder="e.g. BRANCH, MANDANT – empty shows all"
            value={listParams}
            onChange={(v) => set(configListParamsAtom, v)}
          />
          <Text size="xs" muted>
            Comma-separated parameter names, shown in this order. Build details always show all
            parameters.
          </Text>
        </Stack>

        <Stack gap="xs">
          <Input
            label="Parameters shown on the dashboard (optional)"
            placeholder="e.g. BRANCH, MANDANTEN – empty shows branch/Mandant parameters"
            value={dashboardParams}
            onChange={(v) => set(configDashboardParamsAtom, v)}
          />
          <Text size="xs" muted>
            Shown for each favorite on the dashboard. Empty shows every parameter whose name
            contains BRANCH or MANDANT.
          </Text>
        </Stack>

        <Row gap="sm" justify="between">
          <Button
            variant="solid"
            tone="accent"
            disabled={busy === 'saveConfig' || !url.trim() || !username.trim()}
            onPress={() => void handleSaveConfig()}
          >
            {busy === 'saveConfig' ? 'Connecting...' : 'Save & Connect'}
          </Button>
          {hasExistingToken && (
            <Button
              variant="outline"
              tone="danger"
              size="sm"
              disabled={busy === 'clearConfig'}
              onPress={() => void handleClearConfig()}
            >
              Disconnect
            </Button>
          )}
        </Row>
      </Stack>
    </Card>
  )
}

const BUILT_IN_PARAMETER_CLASSES = /^hudson\.model\.(String|Boolean|Choice|Text|Password|Run|File)ParameterDefinition$/

function ParameterField({ param }: { param: JenkinsParameterDef }) {
  const values = read(paramValuesAtom)
  const dynamic = read(paramChoicesAtom)[param.name]
  const current = values[param.name]
  const updateValue = (val: string | boolean) => {
    set(paramValuesAtom, { ...read(paramValuesAtom), [param.name]: val })
  }

  const isPassword = param.type.includes('Password')
  const staticChoices = param.choices && param.choices.length > 0 ? param.choices : null
  const dynamicChoices = dynamic && dynamic.choices.length > 0 ? dynamic.choices : null
  const choices = staticChoices ?? dynamicChoices
  const currentText = String(current ?? '')
  // Keep a value Jenkins no longer lists (e.g. a rebuild of a deleted branch) selectable.
  const keepCurrent = currentText && !dynamic?.multiple && !(choices ?? []).includes(currentText)
  const choiceOptions = choices
    ? [...(keepCurrent ? [currentText] : []), ...choices].map(
        (c) => ({ label: c, value: c })
      )
    : []
  const recent = !choices && !isPassword ? (param.recentValues ?? []) : []
  const pluginType =
    param.className && !BUILT_IN_PARAMETER_CLASSES.test(param.className)
      ? param.className.slice(param.className.lastIndexOf('.') + 1)
      : null

  return (
    <Stack gap="xs">
      {param.type.includes('Boolean') ? (
        <Switch
          label={param.name}
          checked={Boolean(current)}
          onChange={(checked) => updateValue(checked)}
        />
      ) : dynamic?.loading && !staticChoices ? (
        <Row gap="xs" align="center">
          <Text size="sm" weight="semibold">
            {param.name}
          </Text>
          <Spinner label={`Loading choices for ${param.name}`} labelHidden />
        </Row>
      ) : dynamicChoices && dynamic?.multiple ? (
        <Field label={param.name} description="Multiple values are passed comma-separated.">
          <Stack gap="xs">
            {choiceOptions.map((o) => {
              const picked = currentText.split(',').map((v) => v.trim()).filter(Boolean)
              return (
                <Checkbox
                  key={o.value}
                  label={o.label}
                  checked={picked.includes(o.value)}
                  onChange={(checked) => {
                    const rest = picked.filter((v) => v !== o.value)
                    const next = checked ? [...rest, o.value] : rest
                    // Keep Jenkins' order so the value reads like one submitted from Jenkins.
                    const ordered = choiceOptions.map((c) => c.value).filter((v) => next.includes(v))
                    updateValue(ordered.join(','))
                  }}
                />
              )
            })}
          </Stack>
        </Field>
      ) : choices ? (
        <Select
          label={param.name}
          value={currentText || choices[0] || ''}
          options={choiceOptions}
          onChange={(v) => updateValue(v)}
        />
      ) : param.type.includes('Text') ? (
        <Textarea
          label={param.name}
          rows={3}
          value={String(current ?? '')}
          onChange={(v) => updateValue(v)}
        />
      ) : (
        <Input
          label={param.name}
          type={param.type.includes('Password') ? 'password' : 'text'}
          value={String(current ?? '')}
          onChange={(v) => updateValue(v)}
        />
      )}
      {recent.length > 0 && (
        <Select
          label={`Recently used ${param.name}`}
          labelHidden
          placeholder={`Recently used (${recent.length})…`}
          value={recent.includes(currentText) ? currentText : ''}
          options={recent.map((v) => ({ label: v, value: v }))}
          onChange={(v) => updateValue(v)}
        />
      )}
      {dynamic?.error && (
        <Text size="xs" tone="warning">
          {`Could not load choices from Jenkins: ${dynamic.error}`}
        </Text>
      )}
      {pluginType && !choices && (
        <Text size="xs" muted>
          {`${pluginType}: choices are computed by Jenkins and cannot be loaded here${recent.length > 0 ? ' – pick a recently used value or type one' : ''}.`}
        </Text>
      )}
      {param.description && (
        <Text size="xs" tone="secondary">
          {param.description}
        </Text>
      )}
    </Stack>
  )
}

function formatConsoleOutput(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

function ConsoleLogView({
  job,
  log
}: {
  job: JenkinsJob
  log: JenkinsConsoleLog
}) {
  const loading = read(consoleLoadingAtom)
  const busy = read(busyActionAtom)
  const selectedBuild = read(selectedBuildAtom)
  const rawText = formatConsoleOutput(log.text || '(No console output yet)')
  const truncated = rawText.length > CONSOLE_DISPLAY_CHARS
  const displayText = truncated ? rawText.slice(rawText.length - CONSOLE_DISPLAY_CHARS) : rawText
  const url = buildUrl(job, { number: log.buildNumber })
  const shortened = truncated || Boolean(log.omittedBytes)
  const autoRefresh = read(autoRefreshAtom)
  // The full log scrolls inside its own box and starts at the top, so while a build runs the
  // newest lines get their own always-visible box.
  const latestLines = log.building ? displayText.split('\n').slice(-LATEST_OUTPUT_LINES).join('\n') : ''

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            set(consoleLogAtom, null)
            if (selectedBuild === null) ensureJobDetailLoaded(job)
          }}
        >
          {selectedBuild === null ? '← Back to Job' : '← Back to Build'}
        </Button>
        <Row gap="xs" align="center">
          <StatusPill
            status={buildStatus(log)}
            {...(!log.building && !log.result ? { label: 'Done' } : {})}
          />
          {log.building && (
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              disabled={busy === `stop:${job.fullName}:${log.buildNumber}`}
              onPress={() => void handleStopBuild(job.fullName, log.buildNumber)}
            >
              Stop
            </Button>
          )}
          <IconButton
            icon="refresh"
            label="Refresh Console Log"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void openConsoleLog(job.fullName, log.buildNumber)}
          />
          <AutoRefreshToggle />
          {url && (
            <OpenInJenkinsButton url={`${url}console`} label="Open console in Jenkins" />
          )}
        </Row>
      </Row>

      <Row justify="between" align="center">
        <Text size="sm" weight="semibold">
          {job.fullName} #{log.buildNumber}
        </Text>
        {loading && <Spinner size="sm" label="Loading console log" />}
      </Row>

      {log.error && (
        <Callout tone="danger" title="Console Log Error">
          {log.error}
        </Callout>
      )}

      {shortened && (
        <Row justify="between" align="center" gap="xs" wrap>
          <Text size="xs" muted>
            {`Showing the end of the log (${formatBytes(log.textSize)} in total).`}
          </Text>
          {url && (
            <Button
              size="xs"
              variant="outline"
              icon="open-external"
              onPress={() => void shell.openExternal(`${url}consoleText`)}
            >
              Full log
            </Button>
          )}
        </Row>
      )}

      {log.building ? (
        <Stack gap="sm">
          <Text size="xs" muted>
            {autoRefresh
              ? `Latest output · following live every ${CONSOLE_REFRESH_MS / 1000}s`
              : 'Latest output · auto-refresh paused'}
          </Text>
          <CodeView
            code={latestLines}
            label={`Latest console output of ${job.fullName} #${log.buildNumber}`}
            wrap
            maxHeight="none"
          />
          <Collapsible title="Full log">
            <CodeView
              code={displayText}
              label={`Console output of ${job.fullName} #${log.buildNumber}`}
              wrap
              maxHeight="lg"
            />
          </Collapsible>
        </Stack>
      ) : (
        <CodeView
          code={displayText}
          label={`Console output of ${job.fullName} #${log.buildNumber}`}
          wrap
          maxHeight="lg"
        />
      )}
    </Stack>
  )
}

function AutoRefreshToggle() {
  const on = read(autoRefreshAtom)
  return (
    <IconButton
      icon={on ? 'pause' : 'play'}
      label={on ? 'Pause auto-refresh' : 'Resume auto-refresh'}
      size="xs"
      variant="ghost"
      tone={on ? 'accent' : 'neutral'}
      onPress={() => set(autoRefreshAtom, !on)}
    />
  )
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function stageTone(status: string): Tone {
  const s = status.toUpperCase()
  if (s === 'SUCCESS') return 'success'
  if (s === 'FAILED' || s === 'FAILURE') return 'danger'
  if (s === 'UNSTABLE') return 'warning'
  if (s === 'IN_PROGRESS' || s === 'PAUSED_PENDING_INPUT') return 'accent'
  return 'neutral'
}

function BuildDetailView({ job, buildNumber }: { job: JenkinsJob; buildNumber: number }) {
  const detail = read(buildDetailAtom)
  const loading = read(buildDetailLoadingAtom)
  const busy = read(busyActionAtom)
  const jobDetail = read(jobDetailAtom)
  const b = detail?.build
  const url = buildUrl(job, b ?? { number: buildNumber })
  const params = b?.parameters ?? {}
  const paramNames = Object.keys(params)
  const canRebuild = job.buildable && paramNames.length > 0

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            set(selectedBuildAtom, null)
            set(buildDetailAtom, null)
            ensureJobDetailLoaded(job)
          }}
        >
          ← Back to Job
        </Button>
        <Row gap="xs" align="center">
          <IconButton
            icon="refresh"
            label="Refresh Build"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void openBuildDetail(job, buildNumber)}
          />
          <AutoRefreshToggle />
          <OpenInJenkinsButton url={url} />
        </Row>
      </Row>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs" wrap>
            <Stack gap="xs">
              <Heading level={3}>{`${job.name} #${buildNumber}`}</Heading>
              {job.folder && (
                <Text size="xs" muted>
                  {job.folder}
                </Text>
              )}
            </Stack>
            {b && (
              <StatusPill status={buildStatus(b)} />
            )}
          </Row>

          {b?.building && b.estimatedDuration && b.estimatedDuration > 0 && (
            <Progress labelHidden label={`Build #${b.number} progress`} value={buildProgressPercent(b)} />
          )}

          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              onPress={() => void openConsoleLog(job.fullName, buildNumber)}
            >
              Console
            </Button>
            {canRebuild && b && (
              <Button
                size="xs"
                variant="outline"
                tone="accent"
                tooltip="Open Build with Parameters prefilled with this build's values"
                onPress={() => void openRebuild(jobDetail?.job ?? job, b)}
              >
                Rebuild…
              </Button>
            )}
            {b?.building && (
              <Button
                size="xs"
                variant="outline"
                tone="danger"
                disabled={busy === `stop:${job.fullName}:${buildNumber}`}
                onPress={() => void handleStopBuild(job.fullName, buildNumber)}
              >
                Stop
              </Button>
            )}
          </Row>
        </Stack>
      </Card>

      {loading && !detail && (
        <Row justify="center">
          <Spinner label="Loading build" />
        </Row>
      )}

      {detail?.error && (
        <Callout tone="danger" title="Error loading build">
          {detail.error}
        </Callout>
      )}

      {detail && b && !detail.error && (
        <Stack gap="sm">
          <KeyValue
            label="Overview"
            items={[
              ...(b.displayName && b.displayName !== `#${b.number}`
                ? [{ label: 'Name', value: b.displayName }]
                : []),
              {
                label: 'Started',
                value: b.timestamp ? new Date(b.timestamp).toLocaleString() : '–'
              },
              {
                label: 'Duration',
                value: b.building ? `running ${formatDuration(Date.now() - b.timestamp)}` : formatDuration(b.duration)
              },
              ...detail.causes.map((c) => ({ label: 'Cause', value: c })),
              ...(detail.builtOn ? [{ label: 'Agent', value: detail.builtOn }] : []),
              ...(detail.tests
                ? [
                    {
                      label: 'Tests',
                      value: `${detail.tests.totalCount} total · ${detail.tests.failCount} failed · ${detail.tests.skipCount} skipped`,
                      tone: (detail.tests.failCount > 0 ? 'danger' : 'success') as Tone
                    }
                  ]
                : [])
            ]}
          />

          {detail.description && (
            <Text size="sm" muted>
              {detail.description}
            </Text>
          )}

          {paramNames.length > 0 && (
            <Collapsible title={`Parameters (${paramNames.length})`} defaultOpen>
              <KeyValue
                label="Parameters"
                items={paramNames.map((n) => ({ label: n, value: params[n] ?? '', code: true }))}
              />
            </Collapsible>
          )}

          {detail.revisions.length > 0 && (
            <Collapsible title={`Git (${detail.revisions.length})`} defaultOpen>
              <KeyValue
                label="Git revisions"
                items={detail.revisions.flatMap((r) => [
                  {
                    label: r.branches.join(', ') || 'Revision',
                    value: r.sha1.slice(0, 12),
                    code: true
                  },
                  ...r.remoteUrls.map((u) => ({ label: 'Repository', value: u }))
                ])}
              />
            </Collapsible>
          )}

          {detail.stages && detail.stages.length > 0 && (
            <Collapsible title={`Stages (${detail.stages.length})`} defaultOpen>
              <Stack gap="xs">
                {detail.stages.map((s) => (
                  <Row key={s.id} justify="between" align="center" gap="xs">
                    <Text size="sm" truncate>
                      {s.name}
                    </Text>
                    <Row gap="xs" align="center">
                      <Text size="xs" muted>
                        {formatDuration(s.durationMs)}
                      </Text>
                      <Badge tone={stageTone(s.status)}>{s.status.replace(/_/g, ' ')}</Badge>
                    </Row>
                  </Row>
                ))}
              </Stack>
            </Collapsible>
          )}

          {detail.changes.length > 0 && (
            <Collapsible title={`Changes (${detail.changes.length})`}>
              <Stack gap="xs">
                {detail.changes.map((c) => (
                  <Stack key={c.commitId} gap="none">
                    <Text size="sm" truncate>
                      {c.message.split('\n')[0] || c.commitId}
                    </Text>
                    <Text size="xs" muted>
                      {`${c.commitId.slice(0, 10)}${c.author ? ` · ${c.author}` : ''}${c.timestamp ? ` · ${formatRelativeTime(c.timestamp)}` : ''}`}
                    </Text>
                  </Stack>
                ))}
              </Stack>
            </Collapsible>
          )}

          {detail.artifacts.length > 0 && (
            <Collapsible title={`Artifacts (${detail.artifacts.length})`}>
              <Stack gap="xs">
                {detail.artifacts.map((a) => (
                  <Row key={a.relativePath} justify="between" align="center" gap="xs">
                    <Text size="sm" truncate>
                      {a.relativePath}
                    </Text>
                    {url && (
                      <OpenInJenkinsButton
                        url={`${url}artifact/${a.relativePath.split('/').map(encodeURIComponent).join('/')}`}
                        label={`Open ${a.fileName} in Jenkins`}
                      />
                    )}
                  </Row>
                ))}
              </Stack>
            </Collapsible>
          )}
        </Stack>
      )}
    </Stack>
  )
}

function JobDetailView({ job }: { job: JenkinsJob }) {
  const detail = read(jobDetailAtom)
  const loading = read(detailLoadingAtom)
  const consoleLog = read(consoleLogAtom)
  const showParams = read(showParamsFormAtom)
  const busy = read(busyActionAtom)
  const selectedBuild = read(selectedBuildAtom)

  if (consoleLog) {
    return <ConsoleLogView job={job} log={consoleLog} />
  }
  if (selectedBuild !== null) {
    return <BuildDetailView job={job} buildNumber={selectedBuild} />
  }

  const activeJob = detail?.job ?? job
  const parameters = detail?.parameters ?? []
  const builds = detail?.builds ?? []

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            set(selectedJobAtom, null)
            set(jobDetailAtom, null)
            set(consoleLogAtom, null)
          }}
        >
          ← Back
        </Button>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant="ghost"
            onPress={() => void handleToggleFavorite(activeJob.fullName)}
          >
            {activeJob.isFavorite ? '★ Starred' : '☆ Star'}
          </Button>
          {activeJob.url && (
            <IconButton
              icon="open-external"
              label="Open in Jenkins"
              size="xs"
              variant="ghost"
              onPress={() => void shell.openExternal(activeJob.url)}
            />
          )}
          <IconButton
            icon="refresh"
            label="Refresh Job"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void openJobDetail(activeJob)}
          />
          <AutoRefreshToggle />
        </Row>
      </Row>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Stack gap="xs">
              <Heading level={3}>{activeJob.name}</Heading>
              {activeJob.folder && (
                <Text size="xs" tone="secondary">
                  {activeJob.folder}
                </Text>
              )}
            </Stack>
            <StatusPill status={activeJob.status} />
          </Row>

          {activeJob.buildable && (
            <Row gap="sm" align="center">
              {parameters.length === 0 ? (
                <Button
                  size="sm"
                  variant="solid"
                  tone="accent"
                  disabled={busy === `trigger:${activeJob.fullName}`}
                  onPress={() => void handleTriggerBuild(activeJob.fullName)}
                >
                  {busy === `trigger:${activeJob.fullName}` ? 'Triggering...' : 'Build Now'}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="solid"
                  tone="accent"
                  onPress={() =>
                    showParams
                      ? set(showParamsFormAtom, false)
                      : showParamsForm(activeJob.fullName, parameters)
                  }
                >
                  {showParams ? 'Hide Parameters' : `Build with Parameters (${parameters.length})`}
                </Button>
              )}
              {activeJob.inQueue && <Badge tone="warning">In Queue</Badge>}
            </Row>
          )}
        </Stack>
      </Card>

      {showParams && parameters.length > 0 && (
        <Card>
          <Stack gap="sm">
            <Heading level={4}>Build Parameters</Heading>
            {parameters.map((p) => (
              <ParameterField key={p.name} param={p} />
            ))}
            <Row justify="end" gap="sm">
              <Button size="xs" variant="ghost" onPress={() => set(showParamsFormAtom, false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant="solid"
                tone="accent"
                disabled={busy === `trigger:${activeJob.fullName}`}
                onPress={() => void handleTriggerBuild(activeJob.fullName, read(paramValuesAtom))}
              >
                {busy === `trigger:${activeJob.fullName}` ? 'Starting...' : 'Run Build'}
              </Button>
            </Row>
          </Stack>
        </Card>
      )}

      {detail?.error && (
        <Callout tone="danger" title="Error loading job">
          {detail.error}
        </Callout>
      )}

      <Row justify="between" align="center">
        <Heading level={4}>Recent Builds</Heading>
        {loading && <Spinner size="sm" label="Loading builds" />}
      </Row>

      {!loading && builds.length === 0 ? (
        <EmptyState title="No builds yet" description="Trigger a build to see build history." />
      ) : (
        <Stack gap="xs">
          {builds.map((b) => (
            <Card key={b.number}>
              <Stack gap="xs">
                <Row justify="between" align="center">
                  <Row gap="xs" align="center" wrap>
                    <Button
                      size="xs"
                      variant="ghost"
                      tooltip="Show build details"
                      onPress={() => void openBuildDetail(activeJob, b.number)}
                    >
                      {`#${b.number}`}
                    </Button>
                    <StatusPill
                      status={buildStatus(b)}
                    />
                    {b.version && <Badge tone="neutral">{b.version}</Badge>}
                  </Row>
                  <Row gap="xs" align="center">
                    {b.building && (
                      <Button
                        size="xs"
                        variant="outline"
                        tone="danger"
                        disabled={busy === `stop:${activeJob.fullName}:${b.number}`}
                        onPress={() => void handleStopBuild(activeJob.fullName, b.number)}
                      >
                        Stop
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="outline"
                      onPress={() => void openConsoleLog(activeJob.fullName, b.number)}
                    >
                      Console
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onPress={() => void openBuildDetail(activeJob, b.number)}
                    >
                      Details
                    </Button>
                    <OpenInJenkinsButton url={buildUrl(activeJob, b)} />
                  </Row>
                </Row>

                {b.building && b.estimatedDuration && b.estimatedDuration > 0 && (
                  <Progress labelHidden label={`Build #${b.number} progress`} value={buildProgressPercent(b)} />
                )}

                <ParamsLine params={b.parameters} />

                <Row justify="between" align="center">
                  <Text size="xs" tone="secondary">
                    {b.cause ?? 'Triggered'}
                  </Text>
                  <Text size="xs" tone="secondary">
                    {b.building ? 'Running' : formatDuration(b.duration)} ·{' '}
                    {formatRelativeTime(b.timestamp)}
                  </Text>
                </Row>
              </Stack>
            </Card>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function JobCard({ job }: { job: JenkinsJob }) {
  const last = job.lastBuild
  return (
    <Box border={true} background="card" radius="md" padding="sm" gap="xs">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="ghost"
              onPress={() => void handleToggleFavorite(job.fullName)}
            >
              {job.isFavorite ? '★' : '☆'}
            </Button>
            <Button size="xs" variant="ghost" onPress={() => void openJobDetail(job)}>
              {job.name}
            </Button>
          </Row>
          <Row gap="xs" align="center">
            {job.inQueue && <Badge tone="warning">Queued</Badge>}
            <StatusPill
              status={job.status}
            />
          </Row>
        </Row>

        {job.folder && (
          <Text size="xs" tone="secondary">
            {job.folder}
          </Text>
        )}

        {job.building && last?.estimatedDuration && last.estimatedDuration > 0 && (
          <Progress labelHidden label={`${job.name} progress`} value={buildProgressPercent(last)} />
        )}

        <ParamsLine params={last?.parameters} />

        <Row justify="between" align="center">
          <Text size="xs" tone="secondary">
            {last
              ? `#${last.number}${last.version ? ` · ${last.version}` : ''} · ${last.building ? 'Running' : formatDuration(last.duration)} · ${formatRelativeTime(last.timestamp)}`
              : 'No builds yet'}
          </Text>
          <Row gap="xs">
            {last && (
              <Button
                size="xs"
                variant="ghost"
                onPress={() => {
                  set(selectedJobAtom, job)
                  set(selectedBuildAtom, null)
                  void openConsoleLog(job.fullName, last.number)
                }}
              >
                Log
              </Button>
            )}
            <Button size="xs" variant="outline" onPress={() => void openJobDetail(job)}>
              Open
            </Button>
          </Row>
        </Row>
      </Stack>
    </Box>
  )
}

function splitJobName(fullName: string): { shortName: string; folder: string } {
  const idx = fullName.lastIndexOf('/')
  if (idx <= 0) return { shortName: fullName, folder: '' }
  return {
    folder: fullName.slice(0, idx),
    shortName: fullName.slice(idx + 1)
  }
}

function compactText(text: string, maxLen = 34): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen - 1)}…`
}

function QueueList({ queue }: { queue: JenkinsQueueItem[] }) {
  const busy = read(busyActionAtom)

  if (queue.length === 0) {
    return (
      <EmptyState
        title="Build Queue Empty"
        description="No builds are currently waiting for an executor."
      />
    )
  }

  return (
    <Stack gap="xs">
      {queue.map((item) => {
        const { shortName, folder } = splitJobName(item.jobName)
        return (
          <Box key={item.id} border={true} background="card" radius="md" padding="sm">
            <Stack gap="xs">
              <Row justify="between" align="center" gap="xs" wrap>
                <Row gap="xs" align="center" wrap>
                  <Badge tone="accent">
                    {item.buildNumber ? `#${item.buildNumber}` : `Q#${item.id}`}
                  </Badge>
                  <Text size="sm" weight="semibold">
                    {compactText(shortName, 32)}
                  </Text>
                </Row>
                <Row gap="xs" align="center">
                  {item.stuck && <Badge tone="danger">Stuck</Badge>}
                  {item.blocked && <Badge tone="warning">Blocked</Badge>}
                  <Button
                    size="xs"
                    variant="outline"
                    tone="danger"
                    disabled={busy === `cancelQueue:${item.id}`}
                    onPress={() => void handleCancelQueue(item.id, item.jobName)}
                  >
                    Cancel
                  </Button>
                </Row>
              </Row>
              {folder && (
                <Text size="xs" tone="secondary">
                  {folder}
                </Text>
              )}
              <Text size="xs" tone="secondary">
                {item.why || 'Waiting for available executor'}
              </Text>
              <Text size="xs" tone="secondary">
                {item.inQueueSince > 0
                  ? `Queue #${item.id} · Queued ${formatRelativeTime(item.inQueueSince)}`
                  : `Queue #${item.id}`}
              </Text>
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}

type FolderSummary = {
  fullPath: string
  name: string
  total: number
  building: number
  failed: number
  success: number
}

function getFolderViewData(
  jobs: JenkinsJob[],
  currentFolder: string
): { folders: FolderSummary[]; directJobs: JenkinsJob[] } {
  const folderMap = new Map<string, FolderSummary>()
  const directJobs: JenkinsJob[] = []
  const prefix = currentFolder ? `${currentFolder}/` : ''

  for (const job of jobs) {
    const jobFolder = job.folder ?? ''
    if (jobFolder === currentFolder) {
      directJobs.push(job)
      continue
    }
    if (currentFolder && !jobFolder.startsWith(prefix)) {
      continue
    }
    const rest = currentFolder ? jobFolder.slice(prefix.length) : jobFolder
    const nextSegment = rest.split('/')[0]
    if (!nextSegment) continue
    const childPath = currentFolder ? `${currentFolder}/${nextSegment}` : nextSegment

    let entry = folderMap.get(childPath)
    if (!entry) {
      entry = {
        fullPath: childPath,
        name: nextSegment,
        total: 0,
        building: 0,
        failed: 0,
        success: 0
      }
      folderMap.set(childPath, entry)
    }
    entry.total += 1
    if (job.status === 'building') entry.building += 1
    else if (job.status === 'failed' || job.status === 'unstable') entry.failed += 1
    else if (job.status === 'success') entry.success += 1
  }

  const folders = Array.from(folderMap.values()).sort((a, b) => {
    if (a.building !== b.building) return b.building - a.building
    if (a.failed !== b.failed) return b.failed - a.failed
    return a.name.localeCompare(b.name)
  })

  return { folders, directJobs }
}

function FolderCard({ folder }: { folder: FolderSummary }) {
  return (
    <Box border={true} background="card" radius="md" padding="sm">
      <Row justify="between" align="center">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            set(currentFolderAtom, folder.fullPath)
            set(visibleLimitAtom, 40)
          }}
        >
          {`📁 ${folder.name}`}
        </Button>
        <Row gap="xs" align="center">
          {folder.building > 0 && <Badge tone="accent">{`⚡${folder.building}`}</Badge>}
          {folder.failed > 0 && <Badge tone="danger">{`✕${folder.failed}`}</Badge>}
          <Badge tone="neutral">{`${folder.total} jobs`}</Badge>
          <Button
            size="xs"
            variant="outline"
            onPress={() => {
              set(currentFolderAtom, folder.fullPath)
              set(visibleLimitAtom, 40)
            }}
          >
            Open
          </Button>
        </Row>
      </Row>
    </Box>
  )
}

export function setup(ctx: PanelContext): void {
  activeSignal = ctx.signal
  set(showSettingsAtom, false)
  ctx.subscriptions.push(
    plugin.on('jenkins.refreshed', (data) => {
      if (isAborted()) return
      const prevData = read(dashboardAtom)
      set(dashboardAtom, data)
      set(loadingAtom, false)
      if (data.needsSetup && prevData === null) {
        populateSettingsForm(data)
      }
      refreshJobDetailOnDashboardChange(data as JenkinsDashboardData)
    })
  )
  panelVisible = ctx.visible
  const ticker = setInterval(autoRefreshTick, 1000)
  ctx.subscriptions.push({ dispose: () => clearInterval(ticker) })
  void loadDashboard(false)
}

export default function Panel() {
  const data = read(dashboardAtom)
  const loading = read(loadingAtom)
  const mainTab = read(mainTabAtom)
  const statusFilter = read(statusFilterAtom)
  const currentFolder = read(currentFolderAtom)
  const search = read(searchAtom)
  const showSettings = read(showSettingsAtom)
  const selectedJob = read(selectedJobAtom)
  const feedback = read(feedbackAtom)

  const jobs = data?.jobs ?? []
  const queue = data?.queue ?? []
  const activeBuilds = data?.activeBuilds ?? []
  const counts = data?.counts ?? {
    building: 0,
    failed: 0,
    unstable: 0,
    success: 0,
    total: 0,
    queue: 0
  }

  const query = search.trim().toLowerCase()
  const scopedJobs = currentFolder
    ? jobs.filter(
        (j) => j.folder === currentFolder || (j.folder ?? '').startsWith(`${currentFolder}/`)
      )
    : jobs

  const filteredJobs = scopedJobs.filter((job) => {
    if (statusFilter === 'building' && job.status !== 'building') return false
    if (statusFilter === 'failed' && job.status !== 'failed' && job.status !== 'unstable') {
      return false
    }
    if (statusFilter === 'success' && job.status !== 'success') return false
    if (statusFilter === 'favorites' && !job.isFavorite) return false
    if (query && !job.fullName.toLowerCase().includes(query)) return false
    return true
  })

  const isBrowsingFolders = statusFilter === 'all' && !query
  const folderView = isBrowsingFolders ? getFolderViewData(jobs, currentFolder) : null
  const parentFolder = currentFolder.includes('/')
    ? currentFolder.slice(0, currentFolder.lastIndexOf('/'))
    : ''

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Box width={22} height={22} shrink={false}>
            <Image src="assets/jenkins-logo.png" alt="Jenkins" size="full" fit="contain" rounded />
          </Box>
          <Heading level={2}>Jenkins</Heading>
          {data && !data.needsSetup && (
            <Badge tone={data.executors.busy > 0 ? 'accent' : 'neutral'}>
              {data.executors.busy}/{data.executors.total} exec
            </Badge>
          )}
          {data?.fromCache && <Badge tone="warning">Cached</Badge>}
        </Row>
        <Row gap="xs" align="center">
          <IconButton
            icon="settings"
            label="Jenkins Settings"
            size="xs"
            variant="ghost"
            onPress={() => {
              populateSettingsForm(data)
              set(showSettingsAtom, !showSettings)
            }}
          />
          <IconButton
            icon="refresh"
            label="Refresh Jenkins"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void loadDashboard(true)}
          />
        </Row>
      </Row>

      {feedback && (
        <Callout tone={feedback.tone} title={feedback.title}>
          <Row justify="between" align="center">
            <Text size="sm">{feedback.message}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(feedbackAtom, null)}>
              Dismiss
            </Button>
          </Row>
        </Callout>
      )}

      {data?.error && !showSettings && (
        <Callout tone="warning" title="Sync Warning">
          {data.error}
        </Callout>
      )}

      {showSettings || data?.needsSetup ? (
        <SettingsView data={data} />
      ) : selectedJob ? (
        <JobDetailView job={selectedJob} />
      ) : loading && !data ? (
        <Box padding="lg">
          <Row justify="center">
            <Spinner label="Loading Jenkins" />
          </Row>
        </Box>
      ) : (
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Badge tone={counts.building > 0 ? 'accent' : 'neutral'}>
              ⚡ {counts.building} Building
            </Badge>
            <Badge tone={counts.failed > 0 ? 'danger' : 'neutral'}>
              ✕ {counts.failed} Failed
            </Badge>
            <Badge tone={counts.unstable > 0 ? 'warning' : 'neutral'}>
              ⚠ {counts.unstable} Unstable
            </Badge>
            <Badge tone="success">✓ {counts.success} Pass</Badge>
          </Row>

          <Tabs
            label="Jenkins Section"
            value={mainTab}
            onChange={(v) => set(mainTabAtom, v as MainTab)}
          >
            <Tab value="dashboard" label={`★ Dashboard (${jobs.filter((j) => j.isFavorite).length})`}>
              {mainTab === 'dashboard' ? <FavoritesDashboard jobs={jobs} /> : null}
            </Tab>
            <Tab value="builds" label={`Builds (${activeBuilds.length})`}>
              {mainTab === 'builds' ? (
                <BuildsHistoryView activeBuilds={activeBuilds} jobs={jobs} />
              ) : null}
            </Tab>
            <Tab value="queue" label={`Queue (${counts.queue})`}>
              {mainTab === 'queue' ? <QueueList queue={queue} /> : null}
            </Tab>
            <Tab value="jobs" label={`Jobs (${counts.total})`}>
              {mainTab === 'jobs' ? (
                <Stack gap="sm">
                  <Input
                    label="Search jobs"
                    labelHidden
                    type="search"
                    placeholder={
                      currentFolder ? `Search in ${currentFolder}...` : 'Search jobs or folders...'
                    }
                    value={search}
                    onChange={(v) => {
                      set(searchAtom, v)
                      set(visibleLimitAtom, 40)
                    }}
                  />

                  {currentFolder && (
                    <Row justify="between" align="center">
                      <Row gap="xs" align="center">
                        <Button
                          size="xs"
                          variant="ghost"
                          onPress={() => {
                            set(currentFolderAtom, parentFolder)
                            set(visibleLimitAtom, 40)
                          }}
                        >
                          ← Up
                        </Button>
                        <Text size="xs" weight="semibold">
                          {`📁 ${currentFolder}`}
                        </Text>
                      </Row>
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() => {
                          set(currentFolderAtom, '')
                          set(visibleLimitAtom, 40)
                        }}
                      >
                        Root
                      </Button>
                    </Row>
                  )}

                  <Tabs
                    label="Status Filter"
                    value={statusFilter}
                    onChange={(v) => {
                      set(statusFilterAtom, v as StatusFilter)
                      set(visibleLimitAtom, 40)
                    }}
                  >
                    <Tab value="all" label="All">
                      {folderView ? (
                        <FolderBrowserView
                          folders={folderView.folders}
                          directJobs={folderView.directJobs}
                          emptyTotal={jobs.length}
                        />
                      ) : (
                        <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                      )}
                    </Tab>
                    <Tab value="building" label="Building">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                    <Tab value="failed" label="Failed">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                    <Tab value="success" label="Pass">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                    <Tab value="favorites" label="★">
                      <JobList jobs={filteredJobs} emptyTotal={jobs.length} />
                    </Tab>
                  </Tabs>
                </Stack>
              ) : null}
            </Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}

/**
 * Configured dashboard parameters; without configuration the branch and the Mandant parameter:
 * the first non-boolean one whose name contains BRANCH (flags such as `SKIP_BRANCH_CHECK` are
 * true/false) and the first one containing MANDANT.
 */
function dashboardParameters(params: Record<string, string> | undefined): Array<{ name: string; value: string }> {
  const configured = read(dashboardAtom)?.config?.dashboardParameters ?? []
  if (configured.length > 0) return selectParameters(params, configured)
  const all = selectParameters(params, undefined)
  const isFlag = (v: string) => v === 'true' || v === 'false'
  const branch =
    all.find((e) => /^(git_)?branch$/i.test(e.name)) ??
    all.find((e) => /branch/i.test(e.name) && !isFlag(e.value))
  const mandant = all.find((e) => /mandant/i.test(e.name))
  return [branch, mandant].filter((e): e is { name: string; value: string } => Boolean(e))
}

/** Opens the job with "Build with Parameters" already expanded (or the job when it has none). */
async function openBuildForm(job: JenkinsJob): Promise<void> {
  await openJobDetail(job)
  const detail = read(jobDetailAtom)
  if (!isAborted() && detail && detail.parameters.length > 0) {
    showParamsForm(detail.job.fullName, detail.parameters)
  }
}

type MandantDeployment = { mandant: string; build: JenkinsBuildSummary | null; values: string[] }

/**
 * Splits deployments by Mandant: a build with `MANDANTEN=ci-de,ci-at` deploys its branch to both,
 * so each Mandant runs what the newest successful build that included it deployed. Null when the
 * job has no Mandant-like parameter.
 */
function mandantDeployments(job: JenkinsJob): { param: string; rows: MandantDeployment[] } | null {
  const builds = job.recentBuilds ?? []
  const param = builds
    .flatMap((b) => Object.keys(b.parameters ?? {}))
    .find((name) => /mandant/i.test(name))
  if (!param) return null

  const split = (b: JenkinsBuildSummary) =>
    (b.parameters?.[param] ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  const mandants = Array.from(new Set(builds.flatMap(split))).sort((a, b) => a.localeCompare(b))
  const rows = mandants.map((mandant) => {
    const build =
      builds.find((b) => !b.building && b.result === 'SUCCESS' && split(b).includes(mandant)) ?? null
    const values = build
      ? dashboardParameters(build.parameters)
          .filter((e) => e.name !== param)
          .map((e) => e.value)
      : []
    return { mandant, build, values }
  })
  return { param, rows }
}

function FavoriteCard({ job }: { job: JenkinsJob }) {
  const last = job.lastBuild ?? null
  // What runs right now: the last successful build. Undefined means "not loaded", null "never".
  const deployed =
    job.lastSuccessfulBuild ?? (last && !last.building && last.result === 'SUCCESS' ? last : null)
  const deployedParams = dashboardParameters(deployed?.parameters)
  const perMandant = mandantDeployments(job)
  const newer = last && (!deployed || last.number !== deployed.number) ? last : null
  const newerParams = newer ? dashboardParameters(newer.parameters) : []

  return (
    <Box border={true} background="card" radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs" wrap>
          <Button size="xs" variant="ghost" tooltip={job.fullName} onPress={() => void openJobDetail(job)}>
            {compactText(job.name, 32)}
          </Button>
          <StatusPill
            status={job.status}
          />
        </Row>
        {job.folder && (
          <Text size="xs" muted>
            {job.folder}
          </Text>
        )}

        {perMandant && perMandant.rows.length > 0 ? (
          <Stack gap="xs">
            <Text size="xs" muted>
              {`Deployed per ${perMandant.param}`}
            </Text>
            <KeyValue
              label={`Deployed per ${perMandant.param} of ${job.name}`}
              items={perMandant.rows.map((r) => ({
                label: r.mandant,
                value: r.build
                  ? `${r.values.join(' · ') || '–'}  ·  #${r.build.number} · ${formatRelativeTime(r.build.timestamp)}`
                  : `no successful build in the last ${job.recentBuilds?.length ?? 0} builds`,
                ...(r.build ? {} : { tone: 'warning' as Tone })
              }))}
            />
          </Stack>
        ) : deployed ? (
          <Stack gap="xs">
            <Text size="xs" muted>
              {`Deployed · #${deployed.number} · ${formatRelativeTime(deployed.timestamp)}`}
            </Text>
            {deployedParams.length > 0 ? (
              <KeyValue
                label={`Deployed parameters of ${job.name}`}
                items={deployedParams.map((e) => ({ label: e.name, value: e.value, code: true }))}
              />
            ) : (
              <Text size="xs" muted>
                No branch or Mandant parameter.
              </Text>
            )}
          </Stack>
        ) : (
          <Text size="xs" muted>
            {job.lastSuccessfulBuild === null ? 'Never built successfully.' : 'No successful build loaded yet.'}
          </Text>
        )}

        {newer && (
          <Stack gap="xs">
            <Row gap="xs" align="center" wrap>
              <StatusPill
                status={buildStatus(newer)}
                label={`#${newer.number} ${statusLabel(buildStatus(newer))}`}
              />
              <Text size="xs" muted>
                {`latest · ${formatRelativeTime(newer.timestamp)}`}
              </Text>
            </Row>
            {newerParams.length > 0 && (
              <Text size="xs" muted>
                {newerParams.map((e) => `${e.name}: ${e.value}`).join(' · ')}
              </Text>
            )}
            {newer.building && newer.estimatedDuration && newer.estimatedDuration > 0 && (
              <Progress
                label={`${job.name} #${newer.number} progress`}
                labelHidden
                value={buildProgressPercent(newer)}
              />
            )}
          </Stack>
        )}

        <Row justify="end" gap="xs" align="center">
          {last && <OpenInJenkinsButton url={buildUrl(job, last)} />}
          {last && (
            <Button
              size="xs"
              variant="ghost"
              onPress={() => {
                set(selectedJobAtom, job)
                set(selectedBuildAtom, null)
                void openConsoleLog(job.fullName, last.number)
              }}
            >
              Console
            </Button>
          )}
          {job.buildable && (
            <Button size="xs" variant="outline" tone="accent" icon="play" onPress={() => void openBuildForm(job)}>
              Build…
            </Button>
          )}
        </Row>
      </Stack>
    </Box>
  )
}

function FavoritesDashboard({ jobs }: { jobs: JenkinsJob[] }) {
  const favorites = jobs
    .filter((j) => j.isFavorite)
    .slice()
    .sort((a, b) => a.fullName.localeCompare(b.fullName))

  if (favorites.length === 0) {
    return (
      <EmptyState
        icon="star"
        title="No favorites yet"
        description="Star jobs with ☆ in the Jobs tab or on a job page. They show up here with the branch and Mandant that is currently deployed."
      />
    )
  }

  return (
    <Stack gap="xs">
      {favorites.map((job) => (
        <FavoriteCard key={job.fullName} job={job} />
      ))}
    </Stack>
  )
}

function BuildsHistoryView({
  activeBuilds,
  jobs
}: {
  activeBuilds: JenkinsActiveBuild[]
  jobs: JenkinsJob[]
}) {
  const busy = read(busyActionAtom)

  const recentJobs = jobs
    .filter((j) => j.lastBuild && j.lastBuild.timestamp > 0)
    .slice()
    .sort((a, b) => (b.lastBuild?.timestamp ?? 0) - (a.lastBuild?.timestamp ?? 0))
    .slice(0, 20)

  const makeStubJob = (fullName: string, url: string): JenkinsJob => {
    const existing = jobs.find((j) => j.fullName === fullName)
    if (existing) return existing
    const parts = fullName.split('/')
    const name = parts[parts.length - 1] ?? fullName
    const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : undefined
    return {
      fullName,
      name,
      ...(folder ? { folder } : {}),
      color: 'blue_anime',
      status: 'building',
      building: true,
      url: url.replace(/\/\d+\/?$/, '/'),
      buildable: true,
      inQueue: false
    }
  }

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Heading level={3}>{`Running Now (${activeBuilds.length})`}</Heading>
        {activeBuilds.length === 0 ? (
          <Text size="xs" tone="secondary">
            No active builds running on executors right now.
          </Text>
        ) : (
          activeBuilds.map((b) => {
            const { shortName, folder } = splitJobName(b.jobFullName)
            return (
              <Box key={`${b.jobFullName}#${b.number}`} border={true} background="card" radius="md" padding="sm">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="ghost"
                      tooltip={b.jobFullName}
                      onPress={() => void openJobDetail(makeStubJob(b.jobFullName, b.url))}
                    >
                      {compactText(shortName, 32)}
                    </Button>
                    <StatusPill
                      status="building"
                      label={`#${b.number} Building`}
                    />
                  </Row>
                  {folder && (
                    <Text size="xs" tone="secondary">
                      {folder}
                    </Text>
                  )}

                {b.estimatedDuration && b.estimatedDuration > 0 && (
                  <Progress
                    labelHidden
                    label={`${b.jobFullName} #${b.number}`}
                    value={buildProgressPercent({
                      number: b.number,
                      result: null,
                      building: true,
                      timestamp: b.timestamp,
                      duration: b.duration,
                      estimatedDuration: b.estimatedDuration,
                      url: b.url
                    })}
                  />
                )}

                <ParamsLine params={b.parameters} />
                <Text size="xs" tone="secondary">
                  {`${b.executor ?? 'Executor'} · started ${formatRelativeTime(b.timestamp)}`}
                </Text>
                <Row justify="end" gap="xs" align="center">
                  <OpenInJenkinsButton url={b.url} />
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() => void openBuildDetail(makeStubJob(b.jobFullName, b.url), b.number)}
                  >
                    Details
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() => {
                      set(selectedJobAtom, makeStubJob(b.jobFullName, b.url))
                      set(selectedBuildAtom, null)
                      void openConsoleLog(b.jobFullName, b.number)
                    }}
                  >
                    Console
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    tone="danger"
                    disabled={busy === `stop:${b.jobFullName}:${b.number}`}
                    onPress={() => void handleStopBuild(b.jobFullName, b.number)}
                  >
                    Stop
                  </Button>
                </Row>
              </Stack>
            </Box>
            )
          })
        )}
      </Stack>

      <Separator />

      <Stack gap="xs">
        <Heading level={3}>Recent Builds</Heading>
        {recentJobs.length === 0 ? (
          <EmptyState title="No build history" description="No recent builds found." />
        ) : (
          recentJobs.map((job) => {
            const last = job.lastBuild!
            const { shortName, folder } = splitJobName(job.fullName)
            return (
              <Box key={`${job.fullName}#${last.number}`} border={true} background="card" radius="md" padding="sm">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="ghost"
                      tooltip={job.fullName}
                      onPress={() => void openJobDetail(job)}
                    >
                      {compactText(shortName, 32)}
                    </Button>
                    <Row gap="xs" align="center" wrap>
                      {last.version && <Badge tone="neutral">{last.version}</Badge>}
                      <StatusPill
                        status={job.status}
                        label={`#${last.number} ${statusLabel(job.status)}`}
                      />
                    </Row>
                  </Row>
                  {folder && (
                    <Text size="xs" tone="secondary">
                      {folder}
                    </Text>
                  )}
                  <ParamsLine params={last.parameters} />
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Text size="xs" tone="secondary">
                      {`${last.building ? 'Running' : formatDuration(last.duration)} · ${formatRelativeTime(last.timestamp)}`}
                    </Text>
                    <Row gap="xs" align="center">
                      <OpenInJenkinsButton url={buildUrl(job, last)} />
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() => {
                          set(selectedJobAtom, job)
                          set(selectedBuildAtom, null)
                          void openConsoleLog(job.fullName, last.number)
                        }}
                      >
                        Console
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() => void openBuildDetail(job, last.number)}
                      >
                        Details
                      </Button>
                      <Button size="xs" variant="outline" onPress={() => void openJobDetail(job)}>
                        Job
                      </Button>
                    </Row>
                  </Row>
                </Stack>
              </Box>
            )
          })
        )}
      </Stack>
    </Stack>
  )
}

function FolderBrowserView({
  folders,
  directJobs,
  emptyTotal
}: {
  folders: FolderSummary[]
  directJobs: JenkinsJob[]
  emptyTotal: number
}) {
  if (folders.length === 0 && directJobs.length === 0) {
    return (
      <EmptyState
        title="No jobs or folders"
        description={
          emptyTotal === 0
            ? 'No jobs found on this Jenkins server.'
            : 'This folder has no jobs.'
        }
      />
    )
  }

  return (
    <Stack gap="xs">
      {folders.map((folder) => (
        <FolderCard key={folder.fullPath} folder={folder} />
      ))}
      {directJobs.length > 0 && <JobList jobs={directJobs} emptyTotal={emptyTotal} />}
    </Stack>
  )
}

function JobList({ jobs, emptyTotal }: { jobs: JenkinsJob[]; emptyTotal: number }) {
  const limit = read(visibleLimitAtom)
  if (jobs.length === 0) {
    return (
      <EmptyState
        title="No matching jobs"
        description={
          emptyTotal === 0
            ? 'No jobs found on this Jenkins server.'
            : 'Try clearing your search or switching status filter.'
        }
      />
    )
  }

  const visibleJobs = jobs.slice(0, limit)
  const remaining = jobs.length - visibleJobs.length

  return (
    <Stack gap="xs">
      {visibleJobs.map((job) => (
        <JobCard key={job.fullName} job={job} />
      ))}
      {remaining > 0 && (
        <Button
          size="xs"
          variant="outline"
          onPress={() => set(visibleLimitAtom, limit + 40)}
        >
          {`Show more (${remaining} remaining)`}
        </Button>
      )}
    </Stack>
  )
}
