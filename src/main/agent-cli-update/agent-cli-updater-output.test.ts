import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type * as ProcessHost from '@orca/process-host'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OwnAgentCli } from './agent-cli-own-install'

const spawnProcessMock = vi.hoisted(() => vi.fn())

vi.mock('@orca/process-host', async (importOriginal) => {
  const actual = await importOriginal<typeof ProcessHost>()
  return { ...actual, spawnProcess: spawnProcessMock }
})

import { manualUpdateResult } from './agent-cli-updater-output'
import { runAgentCliUpdater, type UpdaterRun } from './agent-cli-updater-process'

const CLI: OwnAgentCli = {
  program: '/opt/homebrew/bin/omp',
  realPath: '/opt/homebrew/bin/omp',
  env: {},
  command: 'omp',
  version: { prefixArgs: [], env: {} }
}

function mockUpdaterRun(
  writes: readonly { stream: 'stdout' | 'stderr'; chunk: string }[],
  exitCode = 1
): Promise<UpdaterRun> {
  spawnProcessMock.mockImplementationOnce(() => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      pid: 1234,
      stdin,
      stdout,
      stderr,
      kill: () => true
    })
    queueMicrotask(() => {
      for (const entry of writes) {
        const target = entry.stream === 'stdout' ? stdout : stderr
        target.write(entry.chunk)
      }
      stdout.end()
      stderr.end()
      child.emit('exit', exitCode, null)
      child.emit('close', exitCode, null)
    })
    return child
  })
  return runAgentCliUpdater({
    program: CLI.program,
    args: ['update'],
    cwd: '/',
    env: {},
    valid: () => true,
    onStart: () => {}
  })
}

afterEach(() => {
  spawnProcessMock.mockReset()
})

describe('agent CLI updater output ordering', () => {
  it('preserves interleaved stdout/stderr order while keeping separate streams', async () => {
    const run = await mockUpdaterRun([
      { stream: 'stdout', chunk: '==> Fetching omp\n' },
      { stream: 'stderr', chunk: 'Warning: outdated CLT\n' },
      { stream: 'stdout', chunk: '==> Upgrading omp\n' },
      { stream: 'stderr', chunk: 'Error: CLT does not support macOS 27.\n' }
    ])

    expect(run.stdout).toBe('==> Fetching omp\n==> Upgrading omp\n')
    expect(run.stderr).toBe('Warning: outdated CLT\nError: CLT does not support macOS 27.\n')
    expect(run.output).toBe(
      [
        '==> Fetching omp',
        'Warning: outdated CLT',
        '==> Upgrading omp',
        'Error: CLT does not support macOS 27.',
        ''
      ].join('\n')
    )

    const result = await manualUpdateResult('omp', CLI, '19.5.1', '19.8.11', run, 'omp update', {})

    expect(result).toEqual({
      ok: false,
      command: 'omp update',
      latestVersion: '19.8.11',
      output: [
        '==> Fetching omp',
        'Warning: outdated CLT',
        '==> Upgrading omp',
        'Error: CLT does not support macOS 27.',
        '',
        'Orca reads OMP 19.5.1 from /opt/homebrew/bin/omp; the latest release is 19.8.11.'
      ].join('\n')
    })
  })

  it('retains the 64 KiB tail across streams so late errors survive verbose stdout', async () => {
    const paddingLine = `${'x'.repeat(99)}\n`
    const writes: { stream: 'stdout' | 'stderr'; chunk: string }[] = [
      { stream: 'stderr', chunk: 'Warning: stale stderr line\n' }
    ]
    for (let i = 0; i < 700; i += 1) {
      writes.push({ stream: 'stdout', chunk: paddingLine })
    }
    writes.push({ stream: 'stderr', chunk: 'Error: final failure reason\n' })

    const run = await mockUpdaterRun(writes)

    expect(run.outputTruncated).toBe(true)
    expect(Buffer.byteLength(run.stdout, 'utf8')).toBe(64 * 1024)
    expect(run.stderr).toBe('Warning: stale stderr line\nError: final failure reason\n')
    const combinedOutput = run.output ?? ''
    expect(Buffer.byteLength(combinedOutput, 'utf8')).toBe(64 * 1024)
    expect(combinedOutput).not.toContain('Warning: stale stderr line')
    expect(combinedOutput.endsWith(`${paddingLine}Error: final failure reason\n`)).toBe(true)

    const result = await manualUpdateResult('omp', CLI, '19.5.1', '19.8.11', run, 'omp update', {})

    expect(result.ok).toBe(false)
    const rendered = result.ok ? '' : result.output
    expect(rendered).not.toContain('Warning: stale stderr line')
    expect(rendered).toContain(
      [
        'Error: final failure reason',
        '',
        'Orca reads OMP 19.5.1 from /opt/homebrew/bin/omp; the latest release is 19.8.11.'
      ].join('\n')
    )
  })

  it('falls back to stdout then stderr when UpdaterRun has no combined output', async () => {
    const legacyRun: UpdaterRun = {
      code: 1,
      signal: null,
      stdout: 'stdout line\n',
      stderr: 'stderr line\n',
      timedOut: false,
      stoppedBecause: 'Stopped by Orca.'
    }

    const result = await manualUpdateResult(
      'omp',
      CLI,
      '19.5.1',
      '19.8.11',
      legacyRun,
      'omp update',
      {}
    )

    expect(result).toEqual({
      ok: false,
      command: 'omp update',
      latestVersion: '19.8.11',
      output: [
        'stdout line',
        'stderr line',
        'Stopped by Orca.',
        '',
        'Orca reads OMP 19.5.1 from /opt/homebrew/bin/omp; the latest release is 19.8.11.'
      ].join('\n')
    })
  })
})
