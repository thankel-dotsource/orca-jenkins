export type JenkinsJobStatus =
  | 'building'
  | 'success'
  | 'failed'
  | 'unstable'
  | 'aborted'
  | 'disabled'
  | 'not_built'

export type JenkinsParameterDef = {
  name: string
  type: string
  defaultValue?: string | boolean
  choices?: string[]
  /** Jenkins class of the definition, e.g. `net.uri.gitparameter.GitParameterDefinition`. */
  className?: string
  /**
   * Set when the choices are computed by Jenkins on demand (`jenkins.parameterChoices`):
   * `git` asks the Git Parameter plugin, `activeChoices` reads the rendered build form.
   */
  choiceSource?: 'git' | 'activeChoices'
  /** Distinct values used in recent builds, newest first. */
  recentValues?: string[]
  description?: string
}

export type JenkinsParameterChoices = {
  choices: string[]
  /** Values Jenkins preselects (e.g. Active Choices `:selected`). */
  selected?: string[]
  /** Check boxes or a multi-select: the value is the selection joined with commas. */
  multiple?: boolean
  error?: string
}

export type JenkinsBuildSummary = {
  number: number
  result: string | null
  building: boolean
  timestamp: number
  duration: number
  estimatedDuration?: number
  url: string
  displayName?: string
  cause?: string
  version?: string
  parameters?: Record<string, string>
}

export type JenkinsJob = {
  fullName: string
  name: string
  folder?: string
  color: string
  status: JenkinsJobStatus
  building: boolean
  url: string
  buildable: boolean
  inQueue: boolean
  lastBuild?: JenkinsBuildSummary | null
  /** Only loaded for favorites: what is actually deployed when the newest build failed. */
  lastSuccessfulBuild?: JenkinsBuildSummary | null
  /** Only loaded for favorites: newest builds first, to tell what each Mandant runs. */
  recentBuilds?: JenkinsBuildSummary[]
  healthScore?: number | null
  isFavorite?: boolean
}

export type JenkinsQueueItem = {
  id: number
  jobName: string
  buildNumber?: number | null
  why: string
  stuck: boolean
  blocked: boolean
  buildable: boolean
  inQueueSince: number
  url?: string
}

export type JenkinsExecutorSummary = {
  busy: number
  total: number
}

export type JenkinsActiveBuild = {
  jobFullName: string
  displayName: string
  number: number
  building: boolean
  result: string | null
  timestamp: number
  duration: number
  estimatedDuration?: number
  url: string
  executor?: string
  parameters?: Record<string, string>
}

export type JenkinsConfigSummary = {
  jenkinsUrl: string
  username: string
  hasToken: boolean
  tokenPreview: string
  pollIntervalSec: number
  viewName: string
  /** Parameter names shown in build lists; empty or missing means all. */
  listParameters?: string[]
  /** Parameter names shown on the favorites dashboard; empty means branch- and Mandant-like names. */
  dashboardParameters?: string[]
}

export type JenkinsStage = {
  id: string
  name: string
  status: string
  durationMs: number
  startTimeMillis?: number
}

export type JenkinsChange = {
  commitId: string
  message: string
  author: string
  timestamp?: number
}

export type JenkinsArtifact = {
  fileName: string
  relativePath: string
}

export type JenkinsTestSummary = {
  failCount: number
  skipCount: number
  totalCount: number
}

export type JenkinsRevision = {
  sha1: string
  branches: string[]
  remoteUrls: string[]
}

export type JenkinsBuildDetail = {
  fullName: string
  build: JenkinsBuildSummary
  description?: string
  builtOn?: string
  causes: string[]
  /** One entry per Git checkout of the build (pipelines with shared libraries have several). */
  revisions: JenkinsRevision[]
  tests?: JenkinsTestSummary
  changes: JenkinsChange[]
  artifacts: JenkinsArtifact[]
  /** Undefined when the Pipeline Stage View API is not available for this job. */
  stages?: JenkinsStage[]
  error?: string
}

export type JenkinsDashboardData = {
  jobs: JenkinsJob[]
  queue: JenkinsQueueItem[]
  activeBuilds: JenkinsActiveBuild[]
  executors: JenkinsExecutorSummary
  counts: {
    building: number
    failed: number
    unstable: number
    success: number
    total: number
    queue: number
  }
  fetchedAt: number
  fromCache?: boolean
  needsSetup?: boolean
  config?: JenkinsConfigSummary
  error?: string
  currentVersion?: string
}

export type JenkinsJobDetail = {
  job: JenkinsJob
  builds: JenkinsBuildSummary[]
  parameters: JenkinsParameterDef[]
  error?: string
}

export type JenkinsConsoleLog = {
  fullName: string
  buildNumber: number
  text: string
  hasMore: boolean
  textSize: number
  /** Bytes at the start of the log that were left out to stay under the panel message limit. */
  omittedBytes?: number
  building: boolean
  result: string | null
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'jenkins.dashboard': { input: { force?: boolean } | undefined; output: JenkinsDashboardData }
    'jenkins.saveConfig': {
      input: {
        jenkinsUrl: string
        username: string
        apiToken?: string
        pollIntervalSec?: number
        viewName?: string
        listParameters?: string
        dashboardParameters?: string
      }
      output: {
        ok: boolean
        error?: string
        userDisplayName?: string
        dashboard?: JenkinsDashboardData
      }
    }
    'jenkins.clearConfig': {
      input: Record<string, never> | undefined
      output: { ok: boolean; dashboard: JenkinsDashboardData }
    }
    'jenkins.jobDetail': {
      input: { fullName: string }
      output: JenkinsJobDetail
    }
    'jenkins.parameterChoices': {
      input: { fullName: string; name: string; className?: string; source: 'git' | 'activeChoices' }
      output: JenkinsParameterChoices
    }
    'jenkins.buildDetail': {
      input: { fullName: string; buildNumber: number }
      output: JenkinsBuildDetail
    }
    'jenkins.consoleLog': {
      input: { fullName: string; buildNumber?: number; start?: number }
      output: JenkinsConsoleLog
    }
    'jenkins.triggerBuild': {
      input: { fullName: string; parameters?: Record<string, string | boolean> }
      output: { ok: boolean; queueUrl?: string; error?: string }
    }
    'jenkins.stopBuild': {
      input: { fullName: string; buildNumber: number }
      output: { ok: boolean; error?: string }
    }
    'jenkins.cancelQueue': {
      input: { id: number }
      output: { ok: boolean; error?: string }
    }
    'jenkins.toggleFavorite': {
      input: { fullName: string }
      output: { ok: boolean; favorites: string[] }
    }
  }

  interface PluginEvents {
    'jenkins.refreshed': JenkinsDashboardData
  }
}
