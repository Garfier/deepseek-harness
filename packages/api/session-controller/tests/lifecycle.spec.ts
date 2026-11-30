/** Idle release policy: quiet-period accounting and retention facts. */

import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionIdleReleaser, type SessionIdleFacts } from '../src/lifecycle.ts'

const id = (value: string): SessionId => brandString<SessionId>(value)

/** Mutable facts plus the clock a test drives by hand. */
function harness(overrides: Partial<SessionIdleFacts> = {}) {
  let now = 0
  const resident = new Set<SessionId>()
  const followers = new Map<SessionId, number>()
  const running = new Set<SessionId>()
  const busy = new Set<SessionId>()
  const released: SessionId[] = []
  const failures: { sessionId: SessionId; error: unknown }[] = []
  const facts: SessionIdleFacts = {
    activated: () => [...resident],
    followers: sessionId => followers.get(sessionId) ?? 0,
    running: sessionId => running.has(sessionId),
    busy: sessionId => Promise.resolve(busy.has(sessionId)),
    release: (sessionId) => {
      released.push(sessionId)
      resident.delete(sessionId)
      return Promise.resolve()
    },
    now: () => now,
    onError: (sessionId, error) => { failures.push({ sessionId, error }) },
    ...overrides,
  }
  const policy = new SessionIdleReleaser({ idleReleaseMs: 600_000, maxResidentSessions: 0 }, facts)
  return {
    policy, resident, followers, running, busy, released, failures,
    advance: (ms: number) => { now += ms },
    setNow: (value: number) => { now = value },
    now: () => now,
  }
}

describe('SessionIdleReleaser', () => {
  it('releases a resident Agent once the quiet period elapsed', async () => {
    const h = harness()
    const session = id('quiet')
    h.resident.add(session)
    h.policy.touch(session)

    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.advance(600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([session])
    expect(h.resident.has(session)).toBe(false)
  })

  it('retains a Session while a follower is attached and restarts the clock when it leaves', async () => {
    const h = harness()
    const session = id('followed')
    h.resident.add(session)
    h.policy.touch(session)
    h.followers.set(session, 1)

    h.advance(3_600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.followers.delete(session)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.advance(599_999)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.advance(1)
    await h.policy.sweep()
    expect(h.released).toEqual([session])
  })

  it('retains a running turn and restarts the quiet period when it settles', async () => {
    const h = harness()
    const session = id('running')
    h.resident.add(session)
    h.policy.touch(session)
    h.running.add(session)

    h.advance(3_600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.running.delete(session)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.advance(600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([session])
  })

  it('retains a Session whose background work is still live and re-arms its clock', async () => {
    const h = harness()
    const session = id('busy')
    h.resident.add(session)
    h.policy.touch(session)
    h.busy.add(session)

    h.advance(600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.busy.delete(session)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.advance(600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([session])
  })

  it('releases above the resident cap oldest-first and skips retained Sessions', async () => {
    const quiet = harness()
    quiet.policy = new SessionIdleReleaser(
      { idleReleaseMs: 600_000, maxResidentSessions: 2 },
      {
        activated: () => [...quiet.resident],
        followers: sessionId => quiet.followers.get(sessionId) ?? 0,
        running: () => false,
        busy: () => Promise.resolve(false),
        release: (sessionId) => {
          quiet.released.push(sessionId)
          quiet.resident.delete(sessionId)
          return Promise.resolve()
        },
        now: quiet.now,
      },
    )
    const oldest = id('oldest')
    const middle = id('middle')
    const newest = id('newest')
    for (const session of [oldest, middle, newest]) {
      quiet.resident.add(session)
      quiet.policy.touch(session)
      quiet.advance(1000)
    }
    quiet.followers.set(newest, 1)

    // Every Session is still inside its quiet period; only the cap forces a release.
    await quiet.policy.sweep()
    expect(quiet.released).toEqual([oldest])
    expect(quiet.resident.has(newest)).toBe(true)

    // The quiet period still governs the rest once it elapses.
    quiet.advance(600_000)
    await quiet.policy.sweep()
    expect(quiet.released).toEqual([oldest, middle])
    expect(quiet.resident.has(newest)).toBe(true)
  })

  it('starts the clock of a resident Session it never observed instead of releasing it', async () => {
    const h = harness()
    const session = id('unseen')
    h.resident.add(session)

    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.advance(600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([session])
  })

  it('keeps a Session resident and reports the failure when release rejects', async () => {
    const error = new Error('dispose failed')
    const released: SessionId[] = []
    const h = harness({
      release: (sessionId) => {
        released.push(sessionId)
        return Promise.reject(error)
      },
    })
    const session = id('stuck')
    h.resident.add(session)
    h.policy.touch(session)
    h.advance(600_000)

    await h.policy.sweep()
    expect(released).toEqual([session])
    expect(h.failures).toEqual([{ sessionId: session, error }])

    // The failed Session keeps its own clock instead of retrying on the next sweep.
    await h.policy.sweep()
    expect(released).toEqual([session])

    h.advance(600_000)
    await h.policy.sweep()
    expect(released).toEqual([session, session])
  })

  it('shares one sweep between overlapping calls', async () => {
    const release = vi.fn(() => Promise.resolve())
    const h = harness({ release })
    const session = id('shared')
    h.resident.add(session)
    h.policy.touch(session)
    h.advance(600_000)

    await Promise.all([h.policy.sweep(), h.policy.sweep(), h.policy.sweep()])
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('forgets the clock of a Session released by another owner', async () => {
    const h = harness()
    const session = id('elsewhere')
    h.resident.add(session)
    h.policy.touch(session)
    h.resident.delete(session)

    await h.policy.sweep()
    h.resident.add(session)
    await h.policy.sweep()
    expect(h.released).toEqual([])

    h.advance(600_000)
    await h.policy.sweep()
    expect(h.released).toEqual([session])
  })
})
