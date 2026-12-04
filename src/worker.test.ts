import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from './worker'

const originalFetch = globalThis.fetch
let activeWorker: TestWorker | undefined

afterEach(async () => {
  globalThis.fetch = originalFetch
  await activeWorker?.deactivate()
  activeWorker = undefined
})

test('jobApiPath and flattenJobs handle nested Jenkins folders and statuses', () => {
  assert.equal(main.jobApiPath('platform/backend/api-gateway'), '/job/platform/job/backend/job/api-gateway')
  assert.equal(main.mapJobStatus('blue_anime', false), 'building')
  assert.equal(main.mapJobStatus('red', false), 'failed')
  assert.equal(main.mapJobStatus('yellow', false), 'unstable')
  assert.equal(main.mapJobStatus('blue', false), 'success')

  const jobs = main.flattenJobs(
    [
      {
        name: 'platform',
        fullName: 'platform',
        jobs: [
          {
            name: 'api-gateway',
            fullName: 'platform/api-gateway',
            color: 'red',
            url: 'https://jenkins.example.dev/job/platform/job/api-gateway/',
            buildable: true,
            inQueue: false,
            lastBuild: {
              number: 42,
              result: 'FAILURE',
              building: false,
              timestamp: 1700000000000,
              duration: 15000,
              url: 'https://jenkins.example.dev/job/platform/job/api-gateway/42/'
            }
          }
        ]
      }
    ],
    new Set(['platform/api-gateway'])
  )

  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]?.fullName, 'platform/api-gateway')
  assert.equal(jobs[0]?.folder, 'platform')
  assert.equal(jobs[0]?.status, 'failed')
  assert.equal(jobs[0]?.isFavorite, true)
})

test('saves config, fetches dashboard, and updates status bar cleanly', async () => {
  const seenUrls: string[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    seenUrls.push(u)
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? ''
    assert.ok(auth.startsWith('Basic '), 'Expected Basic auth header')

    if (u.includes('/me/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'demo', fullName: 'Demo User' })
      } as unknown as Response
    }
    if (u.includes('/queue/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: 101,
              why: 'Waiting for next available executor',
              stuck: false,
              blocked: false,
              buildable: true,
              inQueueSince: 1700000000000,
              task: { fullName: 'core/web-app', name: 'web-app' }
            }
          ]
        })
      } as unknown as Response
    }
    if (u.includes('/computer/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ busyExecutors: 1, totalExecutors: 4 })
      } as unknown as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        jobs: [
          {
            name: 'web-app',
            fullName: 'core/web-app',
            color: 'blue_anime',
            url: 'https://jenkins.example.dev/job/core/job/web-app/',
            buildable: true,
            inQueue: true,
            lastBuild: {
              number: 18,
              result: null,
              building: true,
              timestamp: 1700000000000,
              duration: 0,
              estimatedDuration: 60000,
              url: 'https://jenkins.example.dev/job/core/job/web-app/18/'
            }
          },
          {
            name: 'billing-worker',
            fullName: 'core/billing-worker',
            color: 'red',
            url: 'https://jenkins.example.dev/job/core/job/billing-worker/',
            buildable: true,
            inQueue: false,
            lastBuild: {
              number: 9,
              result: 'FAILURE',
              building: false,
              timestamp: 1699999000000,
              duration: 12000,
              url: 'https://jenkins.example.dev/job/core/job/billing-worker/9/'
            }
          }
        ]
      })
    } as unknown as Response
  }) as typeof fetch

  const host = mockHost()
  activeWorker = await mountWorker(main, { host })

  const saved = await activeWorker.request('jenkins.saveConfig', {
    jenkinsUrl: 'https://jenkins.example.dev/',
    username: 'demo',
    apiToken: 'tok_example_123456',
    pollIntervalSec: 30
  })

  assert.equal(saved.ok, true, saved.error)
  assert.equal(saved.userDisplayName, 'Demo User')
  assert.equal(saved.dashboard?.counts.building, 1)
  assert.equal(saved.dashboard?.counts.failed, 1)
  assert.equal(saved.dashboard?.counts.queue, 1)
  assert.equal(saved.dashboard?.executors.busy, 1)
  assert.equal(saved.dashboard?.executors.total, 4)
  assert.ok(seenUrls.some((u) => u.includes('/me/api/json')))
  assert.deepEqual(activeWorker.refusals, [])
})

test('fetches jobDetail, triggers parameterized build with crumb, and reads consoleLog', async () => {
  let triggeredBody = ''
  let triggeredCrumb = ''

  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('/crumbIssuer/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ crumbRequestField: 'Jenkins-Crumb', crumb: 'crumb-abc' })
      } as unknown as Response
    }
    if (u.includes('/buildWithParameters')) {
      triggeredBody = String(init?.body ?? '')
      triggeredCrumb = (init?.headers as Record<string, string>)['Jenkins-Crumb'] ?? ''
      return {
        ok: true,
        status: 201,
        headers: new Headers({ Location: 'https://jenkins.example.dev/queue/item/55/' })
      } as unknown as Response
    }
    if (u.includes('/logText/progressiveText')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'X-Text-Size': '25', 'X-More-Data': 'false' }),
        text: async () => 'Started by user Demo\nOK\n'
      } as unknown as Response
    }
    if (u.includes('/42/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ number: 42, building: false, result: 'SUCCESS' })
      } as unknown as Response
    }
    if (u.includes('/job/deploy-prod/api/json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: 'deploy-prod',
          fullName: 'deploy-prod',
          color: 'blue',
          url: 'https://jenkins.example.dev/job/deploy-prod/',
          buildable: true,
          inQueue: false,
          property: [
            {
              parameterDefinitions: [
                {
                  name: 'ENV',
                  type: 'ChoiceParameterDefinition',
                  choices: ['staging', 'production'],
                  defaultParameterValue: { value: 'staging' }
                },
                {
                  name: 'DRY_RUN',
                  type: 'BooleanParameterDefinition',
                  defaultParameterValue: { value: true }
                }
              ]
            }
          ],
          builds: [
            {
              number: 42,
              result: 'SUCCESS',
              building: false,
              timestamp: 1700000000000,
              duration: 45000,
              url: 'https://jenkins.example.dev/job/deploy-prod/42/',
              actions: [
                { causes: [{ shortDescription: 'Started by user Demo' }] },
                { parameters: [{ name: 'VERSION', value: '1.2.9' }] }
              ]
            }
          ]
        })
      } as unknown as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ jobs: [], items: [], busyExecutors: 0, totalExecutors: 2 })
    } as unknown as Response
  }) as typeof fetch

  const host = mockHost({
    settings: {
      jenkinsUrl: 'https://jenkins.example.dev',
      username: 'demo',
      apiToken: 'tok_example_123456'
    }
  })
  activeWorker = await mountWorker(main, { host })

  const detail = await activeWorker.request('jenkins.jobDetail', { fullName: 'deploy-prod' })
  assert.equal(detail.parameters.length, 2)
  assert.equal(detail.builds[0]?.cause, 'Started by user Demo')
  assert.equal(detail.builds[0]?.version, '1.2.9')
  assert.equal(detail.builds[0]?.parameters?.VERSION, '1.2.9')
  assert.equal(main.incrementVersion('1.2.9'), '1.2.10')
  assert.equal(main.incrementVersion('v2.0.05'), 'v2.0.06')
  assert.equal(main.incrementVersion('1.0.3-rc.1'), '1.0.3-rc.2')

  const trigger = await activeWorker.request('jenkins.triggerBuild', {
    fullName: 'deploy-prod',
    parameters: { ENV: 'production', DRY_RUN: false }
  })
  assert.equal(trigger.ok, true)
  assert.equal(triggeredCrumb, 'crumb-abc')
  assert.ok(triggeredBody.includes('ENV=production'))
  assert.ok(triggeredBody.includes('DRY_RUN=false'))

  const log = await activeWorker.request('jenkins.consoleLog', {
    fullName: 'deploy-prod',
    buildNumber: 42,
    start: 0
  })
  assert.equal(log.buildNumber, 42)
  assert.equal(log.result, 'SUCCESS')
  assert.ok(log.text.includes('Started by user Demo'))
})

test('parameter helpers parse list settings and collect recent values', () => {
  assert.deepEqual(main.parseListParameters(' BRANCH, MANDANT;BRANCH\n'), ['BRANCH', 'MANDANT'])
  assert.deepEqual(main.parseListParameters(''), [])
  assert.deepEqual(
    main.extractParameters([
      { parameters: [{ name: 'BRANCH', value: 'main' }, { name: 'DRY_RUN', value: false }] },
      { parameters: [{ name: 'SECRET', value: null }] }
    ]),
    { BRANCH: 'main', DRY_RUN: 'false' }
  )
  const builds = [
    { number: 3, result: null, building: false, timestamp: 0, duration: 0, url: '', parameters: { BRANCH: 'main' } },
    { number: 2, result: null, building: false, timestamp: 0, duration: 0, url: '', parameters: { BRANCH: 'feature/x' } },
    { number: 1, result: null, building: false, timestamp: 0, duration: 0, url: '', parameters: { BRANCH: 'main' } }
  ]
  assert.deepEqual(main.collectRecentValues(builds, 'BRANCH'), ['main', 'feature/x'])
  assert.equal(main.isGitParameter('net.uri.gitparameter.GitParameterDefinition', undefined), true)
  assert.equal(main.isGitParameter(undefined, 'PT_BRANCH'), true)
  assert.equal(main.isGitParameter('hudson.model.StringParameterDefinition', 'StringParameterDefinition'), false)
})

test('console log keeps only the tail of large logs and strips console notes', async () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')
  const res = new Response(lines)
  const tail = await main.readResponseTail(res, 1024)
  assert.ok(tail.omittedBytes > 0)
  assert.ok(tail.text.endsWith('line 4999'))
  assert.ok(tail.text.startsWith('line '))
  assert.ok(new TextEncoder().encode(tail.text).length <= 1024)

  const small = await main.readResponseTail(new Response('short log'), 1024)
  assert.equal(small.text, 'short log')
  assert.equal(small.omittedBytes, 0)

  assert.equal(
    main.cleanConsoleText('\x1b[8mha:////4ABC==\x1b[0m[Pipeline] echo\r\n\x1b[32mok\x1b[0m'),
    '[Pipeline] echo\nok'
  )
})

test('normalizes build details with git revisions, tests, changes and stages', () => {
  const detail = main.normalizeBuildDetail(
    'core/deploy',
    {
      number: 7,
      result: 'FAILURE',
      building: false,
      timestamp: 1700000000000,
      duration: 1000,
      url: 'https://jenkins.example.dev/job/core/job/deploy/7/',
      builtOn: 'agent-1',
      actions: [
        { causes: [{ shortDescription: 'Started by user Demo' }] },
        { parameters: [{ name: 'BRANCH', value: 'main' }, { name: 'MANDANT', value: 'acme' }] },
        {
          lastBuiltRevision: { SHA1: 'abcdef1234567890', branch: [{ name: 'origin/main' }] },
          remoteUrls: ['https://git.example.dev/core.git']
        },
        { failCount: 2, skipCount: 1, totalCount: 40 }
      ],
      changeSets: [
        { items: [{ commitId: 'c0ffee', msg: 'Fix login', author: { fullName: 'Dev' }, timestamp: 1 }] }
      ],
      artifacts: [{ fileName: 'app.jar', relativePath: 'target/app.jar' }]
    },
    [{ id: '1', name: 'Build', status: 'SUCCESS', durationMs: 500 }]
  )
  assert.equal(detail.build.parameters?.MANDANT, 'acme')
  assert.deepEqual(detail.causes, ['Started by user Demo'])
  assert.equal(detail.revisions[0]?.branches[0], 'origin/main')
  assert.equal(detail.tests?.failCount, 2)
  assert.equal(detail.changes[0]?.author, 'Dev')
  assert.equal(detail.artifacts[0]?.relativePath, 'target/app.jar')
  assert.equal(detail.stages?.length, 1)
  assert.equal(detail.builtOn, 'agent-1')
})

test('reads Active Choices check boxes and select options from the build form', () => {
  const html =
    '<input name="name" type="hidden" value="BRANCH"><select name="value"><option value="">Retrieving...</option></select>' +
    '<input name="name" type="hidden" value="MANDANTEN"><div class="dynamic_checkbox">' +
    '<input name="value" alt="ci-de" checked="true" type="checkbox" value="ci-de">' +
    '<input name="value" type="checkbox" value="ci-at">' +
    '<input name="value" type="checkbox" value="ci-ch"></div>' +
    '<input name="name" type="hidden" value="JAVA_HOME"><select name="value">' +
    '<option value="/usr/lib/jvm/a/" selected="true">a</option><option value="/usr/lib/jvm/b/">b</option></select>'

  const mandanten = main.parseBuildFormChoices(html, 'MANDANTEN')
  assert.deepEqual(mandanten.choices, ['ci-de', 'ci-at', 'ci-ch'])
  assert.deepEqual(mandanten.selected, ['ci-de'])
  assert.equal(mandanten.multiple, true)

  const javaHome = main.parseBuildFormChoices(html, 'JAVA_HOME')
  assert.deepEqual(javaHome.choices, ['/usr/lib/jvm/a/', '/usr/lib/jvm/b/'])
  assert.deepEqual(javaHome.selected, ['/usr/lib/jvm/a/'])
  assert.equal(javaHome.multiple, undefined)

  assert.deepEqual(main.parseBuildFormChoices(html, 'BRANCH').choices, [])
  assert.ok(main.parseBuildFormChoices(html, 'MISSING').error)
  assert.equal(main.isActiveChoicesParameter('org.biouno.unochoice.ChoiceParameter'), true)
  assert.equal(
    main.isGitParameter('net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition', 'GitParameterDefinition'),
    true
  )
})
