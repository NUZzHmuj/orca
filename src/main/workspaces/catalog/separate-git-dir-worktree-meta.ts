import { isDeepStrictEqual } from 'node:util'
import type { Repo } from '../../../shared/repository/repo-types'
import type { GitWorktreeInfo } from '../../../shared/worktree/types'
import type { WorktreeMeta } from '../../../shared/worktree/meta-types'
import { isGitRepoKind } from '../../../shared/repository/repo-kind'
import {
  composeWorktreeId,
  FOLDER_WORKSPACE_INSTANCE_SEPARATOR,
  splitWorktreeId
} from '../../../shared/worktree/id'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../shared/execution-host/execution-host'
import {
  hostWorktreeTargetForRepo,
  readAllWorktreeMetaForRepo,
  readWorktreeMetaForRepo,
  type HostQualifiedWorktreeMetaStore
} from '../../persistence/host-qualified-worktree-meta'
import { mergeWorktreeMetaForWrite } from '../../persistence/loading-store/worktree-metadata/worktree-meta-write-normalization'
import type { Store } from '../../persistence/loading-store/store'
import { areWorktreePathsEqual } from '../../git/worktrees/catalog/worktree-path-comparison'
import { getLegacySeparateGitDirMainPath } from '../../git/worktrees/catalog/worktree-list-reader'

export type SeparateGitDirAdoptStore = HostQualifiedWorktreeMetaStore & {
  adoptWorktreeIdentity?: Store['adoptWorktreeIdentity']
  setWorktreeMeta?: Store['setWorktreeMeta']
  getWorkspaceSession?: Store['getWorkspaceSession']
}

// Bookkeeping fields discovery writes onto a checkout without user name, comment, or links.
const DISCOVERY_BACKFILL_FIELDS = new Set([
  'lastActivityAt',
  'isUnread',
  'priorWorktreeIds',
  'instanceId',
  'hostId',
  'projectId',
  'projectHostSetupId',
  'sortOrder'
])

const checkedByStore = new WeakMap<SeparateGitDirAdoptStore, Set<string>>()
let metaDefaults: Readonly<Record<string, unknown>> | undefined

function isDiscoveryOnlyMeta(meta: Partial<WorktreeMeta>): boolean {
  metaDefaults ??= mergeWorktreeMetaForWrite(undefined, {})
  const fresh = metaDefaults
  return Object.entries(meta).every(
    ([field, value]) =>
      DISCOVERY_BACKFILL_FIELDS.has(field) ||
      value === undefined ||
      isDeepStrictEqual(value, fresh[field])
  )
}

function collectSessionWorktreeIdsForRepo(
  store: SeparateGitDirAdoptStore,
  repo: Repo
): ReadonlySet<string> {
  const hostId = getRepoExecutionHostId(repo)
  const rawSessions = [store.getWorkspaceSession?.()]
  if (hostId !== LOCAL_EXECUTION_HOST_ID) {
    rawSessions.push(store.getWorkspaceSession?.(hostId))
  }
  const sessions = rawSessions.filter((session) => session !== undefined)
  const prefix = composeWorktreeId(repo.id, '')
  const worktreeKeyPrefix = `worktree:${prefix}`
  const ids = new Set<string>()
  for (const session of sessions) {
    for (const record of [
      session.tabsByWorktree,
      session.unifiedTabs,
      session.tabGroups,
      session.tabGroupLayouts,
      session.activeGroupIdByWorktree,
      session.activeTabIdByWorktree,
      session.activeTabTypeByWorktree,
      session.browserTabsByWorktree,
      session.activeBrowserTabIdByWorktree,
      session.openFilesByWorktree,
      session.activeFileIdByWorktree
    ]) {
      for (const id of Object.keys(record ?? {})) {
        if (id.startsWith(prefix)) {
          ids.add(id)
        } else if (id.startsWith(worktreeKeyPrefix)) {
          ids.add(id.slice('worktree:'.length))
        }
      }
    }
    if (session.activeWorktreeId?.startsWith(prefix)) {
      ids.add(session.activeWorktreeId)
    }
    if (session.activeWorkspaceKey?.startsWith(worktreeKeyPrefix)) {
      ids.add(session.activeWorkspaceKey.slice('worktree:'.length))
    }
  }
  return ids
}

/**
 * Re-key saved metadata, identity aliases, sessions, and layouts from a legacy `--separate-git-dir`
 * `<store>` ID to the normalized `<checkout>` ID without clobbering existing state on `<checkout>`.
 */
export function adoptSeparateGitDirMainWorktreePair(
  store: SeparateGitDirAdoptStore,
  repo: Repo,
  legacyStorePath: string,
  checkoutPath: string,
  moved?: Map<string, string>
): boolean {
  if (
    !store.adoptWorktreeIdentity ||
    !isGitRepoKind(repo) ||
    areWorktreePathsEqual(legacyStorePath, checkoutPath)
  ) {
    return false
  }
  const targetId = composeWorktreeId(repo.id, checkoutPath)
  const allMeta = readAllWorktreeMetaForRepo(store, repo)
  const candidateIds = new Set([
    ...Object.keys(allMeta),
    ...collectSessionWorktreeIdsForRepo(store, repo)
  ])
  const staleIds = [...candidateIds].filter((id) => {
    if (id === targetId || id.includes(FOLDER_WORKSPACE_INSTANCE_SEPARATOR)) {
      return false
    }
    const parsed = splitWorktreeId(id)
    return parsed?.repoId === repo.id && areWorktreePathsEqual(parsed.worktreePath, legacyStorePath)
  })
  if (staleIds.length === 0) {
    return false
  }
  let adopted = false
  for (const staleId of staleIds) {
    const kept = readWorktreeMetaForRepo(store, targetId, repo)
    const replaceDestinationMeta = kept !== undefined && isDiscoveryOnlyMeta(kept)
    const staleTarget = hostWorktreeTargetForRepo(staleId, repo)
    if (store.adoptWorktreeIdentity(staleTarget, targetId, { replaceDestinationMeta })) {
      const migratedMeta = readWorktreeMetaForRepo(store, targetId, repo)
      const prior = migratedMeta?.priorWorktreeIds ?? []
      if (store.setWorktreeMeta && !prior.includes(staleId)) {
        store.setWorktreeMeta(hostWorktreeTargetForRepo(targetId, repo), {
          priorWorktreeIds: [...prior, staleId]
        })
      }
      adopted = true
      moved?.set(staleId, targetId)
    }
  }
  return adopted
}

/** Listing-time one-time migration for `--separate-git-dir <store>/.git` repos (including WSL/runtime). */
export function adoptSeparateGitDirWorktreeMeta(
  store: SeparateGitDirAdoptStore,
  repo: Repo,
  gitWorktrees: readonly Pick<GitWorktreeInfo, 'path'>[],
  markChecked = true
): boolean {
  if (
    !store.adoptWorktreeIdentity ||
    !isGitRepoKind(repo) ||
    getRepoExecutionHostId(repo) !== LOCAL_EXECUTION_HOST_ID ||
    gitWorktrees.length === 0
  ) {
    return false
  }
  let checked = checkedByStore.get(store)
  if (!checked) {
    checked = new Set()
    checkedByStore.set(store, checked)
  }
  if (checked.has(repo.id)) {
    return false
  }
  let adopted = false
  for (const worktree of gitWorktrees) {
    const legacyStorePath =
      getLegacySeparateGitDirMainPath(worktree.path) ??
      (repo.folderUpgradeGitRootPath
        ? getLegacySeparateGitDirMainPath(repo.folderUpgradeGitRootPath)
        : undefined)
    if (legacyStorePath) {
      adopted =
        adoptSeparateGitDirMainWorktreePair(store, repo, legacyStorePath, worktree.path) || adopted
      break
    }
  }
  if (markChecked) {
    checked.add(repo.id)
  }
  return adopted
}
