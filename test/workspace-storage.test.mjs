import test from 'node:test'
import assert from 'node:assert/strict'

import { parseRemoteWorkspaces } from '../lib/host/workspace-storage.js'

test('reads DSH 0.4 workspace storage v3 through default environments', () => {
  const raw = JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: { workspaceIds: ['ws-b', 'ws-a'] },
    tables: {
      workspaces: {
        'ws-a': {
          title: 'alpha',
          defaultEnvironmentId: 'env-a',
          sessionIds: ['s1', 's2', 's3'],
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
        'ws-b': {
          title: 'beta',
          defaultEnvironmentId: 'env-b',
          sessionIds: [],
        },
        'ws-extra': {
          title: 'extra',
          defaultEnvironmentId: 'env-extra',
          sessionIds: ['s4'],
        },
      },
      environments: {
        'env-a': {
          resources: [
            { kind: 'dir', path: '/home/u/alpha' },
            { kind: 'dir', path: '/home/u/shared' },
          ],
        },
        'env-b': { resources: [{ kind: 'dir', path: 'D:\\work\\beta' }] },
        'env-extra': { resources: [{ kind: 'dir', path: '/home/u/extra' }] },
      },
    },
  })

  assert.deepEqual(parseRemoteWorkspaces(raw), [
    {
      id: 'ws-b',
      title: 'beta',
      path: 'D:\\work\\beta',
      sessionCount: 0,
    },
    {
      id: 'ws-a',
      title: 'alpha',
      path: '/home/u/alpha',
      sessionCount: 3,
      updatedAt: '2026-12-18T00:00:00.000Z',
    },
    {
      id: 'ws-extra',
      title: 'extra',
      path: '/home/u/extra',
      sessionCount: 1,
    },
  ])
})

test('keeps DSH 0.3 workspace storage v2 records readable', () => {
  const raw = JSON.stringify({
    global: { workspaceIds: ['ws-1'] },
    tables: {
      workspaces: {
        'ws-1': {
          path: '/home/u/proj',
          title: 'proj',
          sessionIds: ['s1', 's2'],
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
        'ws-2': {
          path: '/home/u/untitled/',
          sessionIds: [],
        },
      },
    },
  })

  assert.deepEqual(parseRemoteWorkspaces(raw), [
    {
      id: 'ws-1',
      title: 'proj',
      path: '/home/u/proj',
      sessionCount: 2,
      updatedAt: '2026-12-18T00:00:00.000Z',
    },
    { id: 'ws-2', title: 'untitled', path: '/home/u/untitled/', sessionCount: 0 },
  ])
})

test('handles malformed or incomplete storage without throwing', () => {
  assert.deepEqual(parseRemoteWorkspaces('not json'), [])
  assert.deepEqual(parseRemoteWorkspaces('null'), [])
  assert.deepEqual(parseRemoteWorkspaces('[]'), [])
  assert.deepEqual(parseRemoteWorkspaces('{"tables":"nope"}'), [])

  const raw = JSON.stringify({
    global: { workspaceIds: ['missing', 42, 'ws-1', 'ws-1'] },
    tables: {
      workspaces: {
        'ws-1': { defaultEnvironmentId: 'bad-env', sessionIds: 'not-an-array' },
        'ws-2': {
          title: '',
          path: 'C:\\Users\\u\\fallback',
          defaultEnvironmentId: 'dir-missing',
          sessionIds: [],
        },
        'ws-3': null,
      },
      environments: {
        'bad-env': { resources: [{ kind: 'file', path: '/not/a/dir' }] },
        'dir-missing': { resources: 'not-an-array' },
      },
    },
  })

  assert.deepEqual(parseRemoteWorkspaces(raw), [
    { id: 'ws-1', title: 'ws-1', path: '', sessionCount: 0 },
    { id: 'ws-2', title: 'fallback', path: 'C:\\Users\\u\\fallback', sessionCount: 0 },
  ])
})
