import { describe, expect, it } from 'vitest'
import type {
  DetectedWorktree,
  DetectedWorktreeListResult
} from '../../../../../../shared/worktree/types'
import { TEST_REPO } from '../../../repos/repo.test-fixture'
import { createTestStore, seedStore } from '../../../testing/app-store-test-fixture'
import { makeTabGroup, makeUnifiedTab } from '../../tabs/tab-group.test-fixture'
import { makeWorktree } from '../worktree.test-fixture'
import { mergeFetchedWorktrees } from './fetched-worktree-merge'

describe('fetched-worktree-prior-identity-migration', () => {
  const repoId = TEST_REPO.id
  const oldId = `${repoId}::/projects/git-store`
  const newId = `${repoId}::/projects/checkout`

  function makeSavedRow(id: string, path: string, priorWorktreeIds?: string[]): DetectedWorktree {
    return {
      ...makeWorktree({
        id,
        repoId,
        path,
        hostId: 'local',
        isMainWorktree: true,
        ...(priorWorktreeIds ? { priorWorktreeIds } : {})
      }),
      ownership: 'orca-managed',
      selectedCheckout: true,
      visible: true
    }
  }

  function publishGitListing(
    store: ReturnType<typeof createTestStore>,
    requestStarted: ReturnType<typeof makeSavedRow>[],
    incoming: ReturnType<typeof makeSavedRow>[]
  ): void {
    const result: DetectedWorktreeListResult = {
      repoId,
      authoritative: true,
      source: 'git',
      worktrees: incoming,
      catalogVersion: { epoch: 'host', sequence: 2 }
    }
    mergeFetchedWorktrees(store.setState, store.getState, {
      repoId,
      hostId: 'local',
      ownerWasMissingAtStart: false,
      requestStartedWorktrees: requestStarted,
      refresh: { status: 'admitted', executionHostId: 'local', result }
    })
  }

  it('re-keys live renderer tabs, groups, terminal layouts, and active selection from priorWorktreeIds', () => {
    const oldRow = makeSavedRow(oldId, '/projects/git-store')
    const newRow = makeSavedRow(newId, '/projects/checkout', [oldId])
    const tab = makeUnifiedTab({
      id: 'tab-1',
      worktreeId: oldId,
      groupId: 'grp-1',
      contentType: 'terminal',
      entityId: 'tab-1',
      sortOrder: 0,
      createdAt: 100
    })
    const group = makeTabGroup({
      id: 'grp-1',
      worktreeId: oldId,
      activeTabId: 'tab-1',
      tabOrder: ['tab-1']
    })

    const store = createTestStore()
    seedStore(store, {
      activeRepoId: repoId,
      activeWorktreeId: oldId,
      activeWorkspaceKey: `worktree:${oldId}`,
      worktreesByRepo: { [repoId]: [oldRow] },
      tabsByWorktree: {
        [oldId]: [
          {
            id: 'tab-1',
            ptyId: 'pty-1',
            worktreeId: oldId,
            title: 'Terminal 1',
            customTitle: null,
            color: null,
            sortOrder: 0,
            createdAt: 100
          }
        ]
      },
      unifiedTabsByWorktree: { [oldId]: [tab] },
      groupsByWorktree: { [oldId]: [group] },
      layoutByWorktree: { [oldId]: { type: 'leaf', groupId: 'grp-1' } },
      activeGroupIdByWorktree: { [oldId]: 'grp-1' }
    })

    publishGitListing(store, [oldRow], [newRow])

    const state = store.getState()
    expect(state.activeWorktreeId).toBe(newId)
    expect(state.activeWorkspaceKey).toBe(`worktree:${newId}`)
    expect(state.tabsByWorktree[oldId]).toBeUndefined()
    expect(state.tabsByWorktree[newId]?.map((item) => [item.id, item.worktreeId])).toEqual([
      ['tab-1', newId]
    ])
    expect(state.unifiedTabsByWorktree[oldId]).toBeUndefined()
    expect(state.unifiedTabsByWorktree[newId]?.map((item) => [item.id, item.worktreeId])).toEqual([
      ['tab-1', newId]
    ])
    expect(state.groupsByWorktree[oldId]).toBeUndefined()
    expect(state.groupsByWorktree[newId]?.map((item) => [item.id, item.worktreeId])).toEqual([
      ['grp-1', newId]
    ])
    expect(state.layoutByWorktree[oldId]).toBeUndefined()
    expect(state.layoutByWorktree[newId]).toEqual({ type: 'leaf', groupId: 'grp-1' })
    expect(state.activeGroupIdByWorktree[oldId]).toBeUndefined()
    expect(state.activeGroupIdByWorktree[newId]).toBe('grp-1')
  })

  it('does not clobber tabs and layouts already saved under the destination worktree ID', () => {
    const oldRow = makeSavedRow(oldId, '/projects/git-store')
    const newRow = makeSavedRow(newId, '/projects/checkout', [oldId])
    const legacyTab = makeUnifiedTab({
      id: 'legacy-tab',
      worktreeId: oldId,
      groupId: 'grp-old',
      contentType: 'terminal',
      entityId: 'legacy-tab',
      sortOrder: 0,
      createdAt: 100
    })
    const existingTab = makeUnifiedTab({
      id: 'existing-tab',
      worktreeId: newId,
      groupId: 'grp-new',
      contentType: 'terminal',
      entityId: 'existing-tab',
      sortOrder: 0,
      createdAt: 200
    })

    const store = createTestStore()
    seedStore(store, {
      activeRepoId: repoId,
      activeWorktreeId: newId,
      worktreesByRepo: { [repoId]: [oldRow, newRow] },
      unifiedTabsByWorktree: {
        [oldId]: [legacyTab],
        [newId]: [existingTab]
      },
      groupsByWorktree: {
        [oldId]: [
          makeTabGroup({
            id: 'grp-old',
            worktreeId: oldId,
            activeTabId: 'legacy-tab',
            tabOrder: ['legacy-tab']
          })
        ],
        [newId]: [
          makeTabGroup({
            id: 'grp-new',
            worktreeId: newId,
            activeTabId: 'existing-tab',
            tabOrder: ['existing-tab']
          })
        ]
      },
      layoutByWorktree: {
        [oldId]: { type: 'leaf', groupId: 'grp-old' },
        [newId]: { type: 'leaf', groupId: 'grp-new' }
      },
      activeGroupIdByWorktree: {
        [oldId]: 'grp-old',
        [newId]: 'grp-new'
      }
    })

    publishGitListing(store, [oldRow, newRow], [newRow])

    const state = store.getState()
    expect(state.unifiedTabsByWorktree[newId]?.map((item) => item.id)).toEqual(['existing-tab'])
    expect(state.layoutByWorktree[newId]).toEqual({ type: 'leaf', groupId: 'grp-new' })
    expect(state.activeGroupIdByWorktree[newId]).toBe('grp-new')
  })
})
