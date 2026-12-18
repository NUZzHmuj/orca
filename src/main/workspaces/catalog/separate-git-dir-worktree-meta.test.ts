import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDefaultWorkspaceSession } from '../../../shared/orca-profiles/constants'
import { hostWorktreeTarget } from '../../../shared/worktree/host-qualified-identity'
import { composeWorktreeId } from '../../../shared/worktree/id'
import type { Tab, TabGroup } from '../../../shared/workspace-layout/tab-groups/tab-types'
import {
  closeTestStores,
  createStore,
  makeRepo,
  testState
} from '../../persistence/persistence-test-harness'
import { terminalTab } from '../../persistence/__fixtures__/wsl-mover/wsl-mover-profile-rows'
import { hashWorktreeId } from '../../pty/history/terminal-history-id'
import { rekeySeparateGitDirWorktreesAtStartup } from './separate-git-dir-startup'
import { adoptSeparateGitDirMainWorktreePair } from './separate-git-dir-worktree-meta'

const local = (id: string) => hostWorktreeTarget({ id, hostId: 'local' })

function listedPath(realPath: string): string {
  return process.platform === 'win32' ? realPath.replace(/\\/g, '/') : realPath
}

function makeUnifiedTerminalTab(id: string, worktreeId: string, groupId: string): Tab {
  return {
    id,
    entityId: id,
    groupId,
    worktreeId,
    contentType: 'terminal',
    label: 'Terminal 1',
    customLabel: null,
    color: null,
    sortOrder: 0,
    createdAt: 100
  }
}

function makeGroup(id: string, worktreeId: string, tabId: string): TabGroup {
  return {
    id,
    worktreeId,
    activeTabId: tabId,
    tabOrder: [tabId]
  }
}

describe('separate-git-dir saved state migration', () => {
  let rootDir = ''

  beforeEach(() => {
    testState.dir = mkdtempSync(join(tmpdir(), 'orca-sep-git-dir-store-'))
    rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-sep-git-dir-repo-')))
  })

  afterEach(async () => {
    await closeTestStores()
    rmSync(testState.dir, { recursive: true, force: true })
    rmSync(rootDir, { recursive: true, force: true })
  })

  function createSeparateGitDirFixture(name: string): {
    storePath: string
    gitDir: string
    checkoutPath: string
    oldId: string
    newId: string
  } {
    const storePath = join(rootDir, `${name}-store`)
    const gitDir = join(storePath, '.git')
    const checkoutPath = join(rootDir, `${name}-checkout`)
    mkdirSync(gitDir, { recursive: true })
    mkdirSync(checkoutPath, { recursive: true })
    writeFileSync(join(checkoutPath, '.git'), `gitdir: ${listedPath(gitDir)}\n`)
    return {
      storePath,
      gitDir,
      checkoutPath,
      oldId: composeWorktreeId('repo-1', listedPath(storePath)),
      newId: composeWorktreeId('repo-1', listedPath(checkoutPath))
    }
  }

  it('migrates displayName, comment, tabs, terminal layouts, and shell history once and stays idempotent', async () => {
    const { checkoutPath, oldId, newId } = createSeparateGitDirFixture('main')
    const written = createStore()
    written.addRepo(makeRepo({ id: 'repo-1', path: checkoutPath, kind: 'git' }))
    written.setWorktreeMeta(local(oldId), {
      displayName: 'Separate Main',
      comment: 'Keep this note'
    })
    written.setWorkspaceSession({
      ...getDefaultWorkspaceSession(),
      activeRepoId: 'repo-1',
      activeWorktreeId: oldId,
      activeWorkspaceKey: `worktree:${oldId}`,
      tabsByWorktree: { [oldId]: [terminalTab('term-1', oldId, null, 'pty-1')] },
      unifiedTabs: { [oldId]: [makeUnifiedTerminalTab('term-1', oldId, 'grp-1')] },
      tabGroups: { [oldId]: [makeGroup('grp-1', oldId, 'term-1')] },
      tabGroupLayouts: { [oldId]: { type: 'leaf', groupId: 'grp-1' } },
      activeGroupIdByWorktree: { [oldId]: 'grp-1' }
    })
    await written.flushPendingOrThrowAsync()
    await closeTestStores()

    const historyRoot = join(testState.dir, 'terminal-history')
    mkdirSync(join(historyRoot, hashWorktreeId(oldId)), { recursive: true })
    writeFileSync(join(historyRoot, hashWorktreeId(oldId), 'bash_history'), 'git status\n')

    const store = createStore()
    const firstPass = await rekeySeparateGitDirWorktreesAtStartup(store, async () => [historyRoot])
    expect([...firstPass.entries()]).toEqual([[oldId, newId]])

    expect(store.getWorktreeMeta(oldId)).toBeUndefined()
    expect(store.getWorktreeMeta(newId)).toMatchObject({
      displayName: 'Separate Main',
      comment: 'Keep this note',
      priorWorktreeIds: [oldId]
    })
    expect(store.getWorktreeMetaForHost(newId, 'local')).toMatchObject({
      displayName: 'Separate Main',
      comment: 'Keep this note',
      priorWorktreeIds: [oldId]
    })

    const session = store.getWorkspaceSession()
    expect(session.activeWorktreeId).toBe(newId)
    expect(session.activeWorkspaceKey).toBe(`worktree:${newId}`)
    expect(session.tabsByWorktree?.[oldId]).toBeUndefined()
    expect(session.tabsByWorktree?.[newId]?.map((tab) => [tab.id, tab.worktreeId])).toEqual([
      ['term-1', newId]
    ])
    expect(session.unifiedTabs?.[oldId]).toBeUndefined()
    expect(session.unifiedTabs?.[newId]?.map((tab) => [tab.id, tab.worktreeId])).toEqual([
      ['term-1', newId]
    ])
    expect(session.tabGroups?.[oldId]).toBeUndefined()
    expect(session.tabGroups?.[newId]?.map((group) => [group.id, group.worktreeId])).toEqual([
      ['grp-1', newId]
    ])
    expect(session.tabGroupLayouts?.[oldId]).toBeUndefined()
    expect(session.tabGroupLayouts?.[newId]).toEqual({ type: 'leaf', groupId: 'grp-1' })
    expect(session.activeGroupIdByWorktree?.[oldId]).toBeUndefined()
    expect(session.activeGroupIdByWorktree?.[newId]).toBe('grp-1')
    expect(existsSync(join(historyRoot, hashWorktreeId(newId), 'bash_history'))).toBe(true)

    const secondPass = await rekeySeparateGitDirWorktreesAtStartup(store, async () => [historyRoot])
    expect(secondPass.size).toBe(0)
    expect(store.getWorktreeMeta(newId)?.displayName).toBe('Separate Main')
    expect(store.getWorkspaceSession().tabGroupLayouts?.[newId]).toEqual({
      type: 'leaf',
      groupId: 'grp-1'
    })
  })

  it('replaces discovery-only backfill on the destination but never clobbers user state or tabs', async () => {
    const backfill = createSeparateGitDirFixture('backfill')
    const store = createStore()
    const repo = makeRepo({ id: 'repo-1', path: backfill.checkoutPath, kind: 'git' })
    store.addRepo(repo)
    store.setWorktreeMeta(local(backfill.oldId), {
      displayName: 'Migrated Name',
      comment: 'Migrated Comment'
    })
    store.setWorktreeMeta(local(backfill.newId), { lastActivityAt: 200, isUnread: false })
    store.setWorkspaceSession({
      ...getDefaultWorkspaceSession(),
      tabsByWorktree: {
        [backfill.oldId]: [terminalTab('term-old', backfill.oldId, null, 'pty-old')]
      }
    })

    const migrated = await rekeySeparateGitDirWorktreesAtStartup(store, async () => [])
    expect([...migrated.entries()]).toEqual([[backfill.oldId, backfill.newId]])
    expect(store.getWorktreeMeta(backfill.newId)).toMatchObject({
      displayName: 'Migrated Name',
      comment: 'Migrated Comment'
    })
    expect(store.getWorkspaceSession().tabsByWorktree?.[backfill.newId]?.[0]?.id).toBe('term-old')

    const collision = createSeparateGitDirFixture('collision')
    const collisionRepo = makeRepo({ id: 'repo-2', path: collision.checkoutPath, kind: 'git' })
    const oldCollisionId = composeWorktreeId('repo-2', listedPath(collision.storePath))
    const newCollisionId = composeWorktreeId('repo-2', listedPath(collision.checkoutPath))
    store.addRepo(collisionRepo)
    store.setWorktreeMeta(local(oldCollisionId), {
      displayName: 'Legacy Name',
      comment: 'Legacy Comment'
    })
    store.setWorktreeMeta(local(newCollisionId), {
      displayName: 'Existing Target Name',
      comment: 'Existing Target Comment'
    })
    store.setWorkspaceSession({
      ...getDefaultWorkspaceSession(),
      tabsByWorktree: {
        [oldCollisionId]: [terminalTab('legacy-tab', oldCollisionId, null, 'pty-legacy')],
        [newCollisionId]: [terminalTab('target-tab', newCollisionId, null, 'pty-target')]
      }
    })

    expect(
      adoptSeparateGitDirMainWorktreePair(
        store,
        collisionRepo,
        collision.storePath,
        listedPath(collision.checkoutPath)
      )
    ).toBe(false)
    expect(store.getWorktreeMeta(newCollisionId)).toMatchObject({
      displayName: 'Existing Target Name',
      comment: 'Existing Target Comment'
    })
    expect(store.getWorkspaceSession().tabsByWorktree?.[newCollisionId]?.[0]?.id).toBe('target-tab')
  })

  it('ignores ordinary repos and linked worktrees during startup re-key', async () => {
    const ordinaryPath = join(rootDir, 'ordinary')
    mkdirSync(join(ordinaryPath, '.git'), { recursive: true })

    const sharedStore = join(rootDir, 'shared-store')
    const linkedAdmin = join(sharedStore, '.git', 'worktrees', 'feat')
    const linkedPath = join(rootDir, 'linked-feat')
    mkdirSync(linkedAdmin, { recursive: true })
    mkdirSync(linkedPath, { recursive: true })
    writeFileSync(join(linkedAdmin, 'commondir'), '../..\n')
    writeFileSync(join(linkedPath, '.git'), `gitdir: ${listedPath(linkedAdmin)}\n`)

    const store = createStore()
    store.addRepo(makeRepo({ id: 'repo-ordinary', path: ordinaryPath, kind: 'git' }))
    store.addRepo(makeRepo({ id: 'repo-linked', path: linkedPath, kind: 'git' }))
    const storeId = composeWorktreeId('repo-linked', listedPath(sharedStore))
    store.setWorktreeMeta(local(storeId), { displayName: 'Shared Main' })

    const moved = await rekeySeparateGitDirWorktreesAtStartup(store, async () => [])
    expect(moved.size).toBe(0)
    expect(store.getWorktreeMeta(storeId)?.displayName).toBe('Shared Main')
  })
})
