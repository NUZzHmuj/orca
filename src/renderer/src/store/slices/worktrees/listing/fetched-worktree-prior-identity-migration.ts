import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { workspaceKeyOfRow } from '../../../../../../shared/workspace/identity/workspace-scope'
import type { Worktree } from '../../../../../../shared/worktree/types'
import type { AppState } from '../../../types'
import { buildWorktreeRenameState } from '../session/worktree-identity-rename-state'
import { hasRemoteFolderTwin } from '../session/local-folder-upgrade-migration'

const EMPTY_MIGRATED_IDS: ReadonlySet<string> = new Set()

function isRemoteHost(executionHostId: string | undefined): boolean {
  return Boolean(executionHostId && executionHostId !== LOCAL_EXECUTION_HOST_ID)
}

function hasExistingLayoutState(s: AppState, worktreeId: string): boolean {
  return (
    (s.tabsByWorktree[worktreeId]?.length ?? 0) > 0 ||
    (s.unifiedTabsByWorktree[worktreeId]?.length ?? 0) > 0 ||
    (s.groupsByWorktree[worktreeId]?.length ?? 0) > 0 ||
    s.layoutByWorktree[worktreeId] !== undefined ||
    (s.browserTabsByWorktree?.[worktreeId]?.length ?? 0) > 0 ||
    (s.openFiles ?? []).some((file) => file.worktreeId === worktreeId)
  )
}

function hasMigratableRendererState(s: AppState, worktreeId: string): boolean {
  return (
    hasExistingLayoutState(s, worktreeId) ||
    s.activeWorktreeId === worktreeId ||
    s.activeWorkspaceKey === workspaceKeyOfRow(worktreeId)
  )
}

function ownsRendererWorktreeState(
  s: AppState,
  worktreeId: string,
  hostId: ExecutionHostId
): boolean {
  if (hostId === LOCAL_EXECUTION_HOST_ID) {
    return !hasRemoteFolderTwin(s, worktreeId)
  }
  const unifiedTabs = s.unifiedTabsByWorktree[worktreeId] ?? []
  if (
    unifiedTabs.some((tab) => !isRemoteHost(tab.executionHostId) || tab.executionHostId !== hostId)
  ) {
    return false
  }
  return !(s.openFiles ?? []).some(
    (file) => file.worktreeId === worktreeId && !file.runtimeEnvironmentId
  )
}

function collectMigrationPairs(
  s: AppState,
  incomingWorktrees: readonly Worktree[],
  hostId: ExecutionHostId
): [oldId: string, newId: string][] {
  if (!incomingWorktrees.some((worktree) => (worktree.priorWorktreeIds?.length ?? 0) > 0)) {
    return []
  }
  const incomingIds = new Set(incomingWorktrees.map((worktree) => worktree.id))
  const claimedOldIds = new Set<string>()
  const pairs: [string, string][] = []
  for (const worktree of incomingWorktrees) {
    if (worktree.isArchived || !worktree.priorWorktreeIds?.length) {
      continue
    }
    // Never clobber tabs or layouts already saved under the destination ID.
    if (hasExistingLayoutState(s, worktree.id)) {
      continue
    }
    for (const priorId of worktree.priorWorktreeIds) {
      if (
        priorId === worktree.id ||
        incomingIds.has(priorId) ||
        claimedOldIds.has(priorId) ||
        !hasMigratableRendererState(s, priorId) ||
        !ownsRendererWorktreeState(s, priorId, hostId)
      ) {
        continue
      }
      claimedOldIds.add(priorId)
      pairs.push([priorId, worktree.id])
      break
    }
  }
  return pairs
}

export function findMigratablePriorWorktreeIds(
  s: AppState,
  incomingWorktrees: readonly Worktree[],
  hostId: ExecutionHostId
): ReadonlySet<string> {
  const pairs = collectMigrationPairs(s, incomingWorktrees, hostId)
  return pairs.length === 0 ? EMPTY_MIGRATED_IDS : new Set(pairs.map(([oldId]) => oldId))
}

/**
 * Re-key live renderer tabs, groups, pane layouts, and active pointers when a fetched worktree
 * announces a `priorWorktreeIds` migration (e.g. `--separate-git-dir` `<store>` -> `<checkout>`).
 */
export function reconcilePriorWorktreeIdentities(
  s: AppState,
  incomingWorktrees: readonly Worktree[],
  hostId: ExecutionHostId
): { statePatch: Partial<AppState>; migratedOldIds: ReadonlySet<string> } {
  const pairs = collectMigrationPairs(s, incomingWorktrees, hostId)
  if (pairs.length === 0) {
    return { statePatch: {}, migratedOldIds: EMPTY_MIGRATED_IDS }
  }
  let working: AppState = s
  const statePatch: Partial<AppState> = {}
  const migratedOldIds = new Set<string>()
  for (const [oldId, newId] of pairs) {
    const renamePatch = buildWorktreeRenameState(working, oldId, newId)
    if (Object.keys(renamePatch).length > 0) {
      Object.assign(statePatch, renamePatch)
      working = { ...working, ...renamePatch }
      migratedOldIds.add(oldId)
    }
  }
  return { statePatch, migratedOldIds }
}
