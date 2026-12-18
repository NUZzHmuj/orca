import { lstat, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Repo } from '../../../shared/repository/repo-types'
import { isGitRepoKind } from '../../../shared/repository/repo-kind'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../shared/execution-host/execution-host'
import { getRuntimePathBasename } from '../../../shared/file-access/cross-platform-path'
import { parseGitdirMarkerPayload } from '../../../shared/git/metadata/gitdir-marker-payload'
import type { Store } from '../../persistence/loading-store/store'
import { isWslBackedPath } from '../../wsl/filesystem/wsl-mapped-drive-last-known'
import {
  areWorktreePathsEqual,
  gitListingDrivePathSpelling,
  stripNestedDotGitSegment
} from '../../git/worktrees/catalog/worktree-path-comparison'
import { getHistoryRoot, listWslHistoryRootsAsync } from '../../pty/history/terminal-history-paths'
import { hashWorktreeId } from '../../pty/history/terminal-history-id'
import {
  adoptSeparateGitDirMainWorktreePair,
  type SeparateGitDirAdoptStore
} from './separate-git-dir-worktree-meta'

type StartupStore = SeparateGitDirAdoptStore & {
  getRepos: () => Repo[]
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false
  )

async function resolveSeparateGitDirLegacyPair(
  repo: Repo
): Promise<{ legacyStorePath: string; checkoutPath: string } | null> {
  const dotGit = join(repo.path, '.git')
  const dotGitStat = await lstat(dotGit).catch(() => null)
  // Ordinary repos have a regular `.git` directory: exit after one lstat with no reads or Git spawns.
  if (!dotGitStat || (dotGitStat.isDirectory() && !dotGitStat.isSymbolicLink())) {
    return null
  }
  const realCheckout = await realpath(repo.path).catch(() => repo.path)
  let commonDir: string | null = null
  if (dotGitStat.isSymbolicLink()) {
    const target = await realpath(dotGit).catch(() => null)
    const targetStat = target ? await stat(target).catch(() => null) : null
    if (!target || !targetStat?.isDirectory()) {
      return null
    }
    commonDir = target
  } else if (dotGitStat.isFile()) {
    const content = await readFile(dotGit, 'utf8').catch(() => '')
    const pointer = parseGitdirMarkerPayload(content)
    if (!pointer) {
      return null
    }
    const resolvedGitDir = resolve(realCheckout, pointer)
    // Linked worktrees live under `<common>/worktrees/<name>` and carry a `commondir` marker.
    if (
      getRuntimePathBasename(dirname(resolvedGitDir)) === 'worktrees' ||
      (await exists(join(resolvedGitDir, 'commondir')))
    ) {
      return null
    }
    commonDir = await realpath(resolvedGitDir).catch(() => resolvedGitDir)
  }
  if (!commonDir) {
    return null
  }
  const legacyStorePath = stripNestedDotGitSegment(commonDir)
  if (!legacyStorePath || areWorktreePathsEqual(legacyStorePath, realCheckout)) {
    return null
  }
  const checkoutPath = repo.folderUpgradeGitRootPath
    ? repo.path
    : gitListingDrivePathSpelling(realCheckout)
  return { legacyStorePath, checkoutPath }
}

async function moveShellHistory(root: string, oldId: string, newId: string): Promise<void> {
  const from = join(root, hashWorktreeId(oldId))
  const to = join(root, hashWorktreeId(newId))
  if (!(await exists(from)) || (await exists(to))) {
    return
  }
  await rename(from, to)
  const metaPath = join(to, 'meta.json')
  const meta: unknown = await readFile(metaPath, 'utf8').then(JSON.parse, () => null)
  if (meta && typeof meta === 'object' && 'worktreeId' in meta && meta.worktreeId === oldId) {
    await writeFile(metaPath, JSON.stringify({ ...meta, worktreeId: newId }), { mode: 0o600 })
  }
}

/**
 * Re-key saved `repoId::<store>` state for `--separate-git-dir <store>/.git` repos to
 * `repoId::<checkout>` before any renderer hydrates sessions, moving shell history alongside it.
 */
export async function rekeySeparateGitDirWorktreesAtStartup(
  store: StartupStore,
  shellHistoryRoots: () => Promise<readonly string[]> = async () => [
    getHistoryRoot(),
    ...(await listWslHistoryRootsAsync())
  ]
): Promise<ReadonlyMap<string, string>> {
  const moved = new Map<string, string>()
  try {
    for (const repo of store.getRepos()) {
      if (
        !store.adoptWorktreeIdentity ||
        !isGitRepoKind(repo) ||
        getRepoExecutionHostId(repo) !== LOCAL_EXECUTION_HOST_ID ||
        isWslBackedPath(repo.path)
      ) {
        continue
      }
      const pair = await resolveSeparateGitDirLegacyPair(repo)
      if (!pair) {
        continue
      }
      adoptSeparateGitDirMainWorktreePair(
        store,
        repo,
        pair.legacyStorePath,
        pair.checkoutPath,
        moved
      )
    }
  } catch (error) {
    // Launch must never fail on this: listing-time adoption still re-keys later.
    console.error('[worktrees] separate-git-dir startup re-key failed:', error)
    return moved
  }
  if (moved.size === 0) {
    return moved
  }
  for (const root of await shellHistoryRoots()) {
    for (const [oldId, newId] of moved) {
      try {
        await moveShellHistory(root, oldId, newId)
      } catch (error) {
        console.warn('[worktrees] could not move shell history for a re-keyed worktree:', error)
      }
    }
  }
  return moved
}

/** Only the authoritative desktop store re-keys at startup; runtime/orcad stores adopt on list. */
export async function rekeySeparateGitDirWorktreesForStartup(
  store: Store,
  context: { storageAuthority: string },
  shellHistoryRoots?: () => Promise<readonly string[]>
): Promise<ReadonlyMap<string, string>> {
  if (context.storageAuthority !== 'desktop') {
    return new Map()
  }
  return rekeySeparateGitDirWorktreesAtStartup(store, shellHistoryRoots)
}
