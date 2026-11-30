/** Idle release policy for Agents this Host activated for a Web client. */

import type { SessionId } from '@deepseek-ai/dsh-session'

/** Deployment policy for {@link SessionIdleReleaser}. */
export interface SessionIdlePolicy {
  /** Quiet period after the last observed activity before a resident Agent may be released. */
  readonly idleReleaseMs: number
  /**
   * Cap on resident Agents; zero applies only the quiet period. Sessions above
   * the cap are released oldest-first, subject to the same retention facts.
   */
  readonly maxResidentSessions: number
}

/**
 * Host facts the release policy reads. Each answer is authoritative: a
 * Session is retained while any of them keeps it alive.
 */
export interface SessionIdleFacts {
  /** Sessions this Host activated, in no promised order. */
  readonly activated: () => readonly SessionId[]
  /** Followers currently attached to one Session. */
  readonly followers: (sessionId: SessionId) => number
  /** Whether the Session's Agent is running a turn. */
  readonly running: (sessionId: SessionId) => boolean
  /** Whether work outside the turn keeps the Session alive, such as running jobs or live subagents. */
  readonly busy: (sessionId: SessionId) => Promise<boolean>
  /** Tear one Agent down; resolves after its Session left the store. */
  readonly release: (sessionId: SessionId) => Promise<void>
  /** Clock injection for tests. */
  readonly now?: () => number
  /** Report one release failure; the Session stays resident for a later sweep. */
  readonly onError?: (sessionId: SessionId, error: unknown) => void
}

/**
 * Decide when this Host may stop paying for an Agent it activated.
 *
 * An activated Session keeps its complete event log inside the Host process,
 * so a Session whose followers have left and whose work has settled keeps
 * growing the process until its Agent is torn down. This class owns the
 * decision and the quiet-period clock only: it holds no Session or Agent
 * state and performs no teardown beyond delegating to
 * {@link SessionIdleFacts.release}.
 */
export class SessionIdleReleaser {
  private readonly lastActive = new Map<SessionId, number>()
  private sweeping: Promise<void> | undefined

  /**
   * @param policy - quiet period and resident cap.
   * @param facts - retention and teardown seams owned by the Host.
   */
  constructor(
    private readonly policy: SessionIdlePolicy,
    private readonly facts: SessionIdleFacts,
  ) {}

  /**
   * Restart one Session's quiet period.
   * @param sessionId - Session that received activity.
   */
  touch(sessionId: SessionId): void {
    this.lastActive.set(sessionId, this.now())
  }

  /**
   * Drop the quiet-period record of a Session that is no longer resident.
   * @param sessionId - Session this Host no longer owns.
   */
  forget(sessionId: SessionId): void {
    this.lastActive.delete(sessionId)
  }

  /**
   * Release every resident Agent that no retention fact keeps alive.
   * Overlapping calls share one sweep.
   * @returns resolution after this or the shared sweep finished.
   */
  sweep(): Promise<void> {
    if (this.sweeping !== undefined) return this.sweeping
    const running = this.run().finally(() => {
      if (this.sweeping === running) this.sweeping = undefined
    })
    this.sweeping = running
    return running
  }

  private async run(): Promise<void> {
    const resident = [...this.facts.activated()]
    const owned = new Set(resident)
    for (const sessionId of [...this.lastActive.keys()]) {
      if (!owned.has(sessionId)) this.lastActive.delete(sessionId)
    }
    const ordered = resident.sort((left, right) => this.activeAt(left) - this.activeAt(right))
    const excess = this.policy.maxResidentSessions > 0
      ? Math.max(0, ordered.length - this.policy.maxResidentSessions)
      : 0
    for (const [index, sessionId] of ordered.entries()) {
      if (!this.due(sessionId, index, excess)) continue
      if (await this.facts.busy(sessionId)) {
        this.touch(sessionId)
        continue
      }
      // The asynchronous retention check yielded; re-read the synchronous facts.
      if (!this.due(sessionId, index, excess)) continue
      try {
        await this.facts.release(sessionId)
        this.lastActive.delete(sessionId)
      } catch (error: unknown) {
        // Keep the Session resident and restart its quiet period so the next
        // sweep retries instead of reporting the same failure every interval.
        this.touch(sessionId)
        this.facts.onError?.(sessionId, error)
      }
    }
  }

  /** Whether this Session has no follower, no turn, and an elapsed quiet period or an over-capacity slot. */
  private due(sessionId: SessionId, index: number, excess: number): boolean {
    if (this.facts.followers(sessionId) > 0 || this.facts.running(sessionId)) {
      this.touch(sessionId)
      return false
    }
    if (index < excess) return true
    const last = this.lastActive.get(sessionId)
    if (last === undefined) {
      // A resident Session this policy never observed starts its clock now
      // instead of being released on the strength of a missing record.
      this.touch(sessionId)
      return false
    }
    return this.now() - last >= this.policy.idleReleaseMs
  }

  private activeAt(sessionId: SessionId): number {
    return this.lastActive.get(sessionId) ?? this.now()
  }

  private now(): number {
    return this.facts.now?.() ?? Date.now()
  }
}
