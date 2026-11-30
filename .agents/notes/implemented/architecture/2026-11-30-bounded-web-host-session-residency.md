# Agent Note: Bound Web Host residency for activated and prepared Sessions

Status: implemented

English | [中文](2026-11-30-bounded-web-host-session-residency.zh.md)

## Problem

A Web Host keeps a Session's complete event log in memory while it holds that Session. Two independent owners did so without a bound.

The Client's event stream sent `session.follow` with `activate`, so opening a Session, or restoring one after a reload, resumed an Agent for it. `ApiSessionAgentController.resolveObservedAgent` discarded the returned `AgentHandle`, so no later owner could release that Agent: a Session stayed resident from its first open until the process restarted.

The prepared-Session cache in `session-query` separately retained every cold Session it had prepared, up to five, keyed by durable revision.

Measured on the shipped Web profile, the Host reached 2.55 GB median and 4.34 GB peak heap against the 4.5 GB V8 default ceiling on this host. Near the ceiling, Mark-Compact pauses of 1.2-2.2 s appeared with mutator utilization down to 0.06, GC consumed 9-29% of wall time in the worst windows, and the process hit `Reached heap limit` three times in three days. Restarting produced the same curve again: heap rose from 0.5 GB to 3.1 GB in forty seconds as the browser restored a few large Sessions.

## Decision

Retain the handle. `ApiSessionAgentController` keeps the `AgentHandle` from every resume it performs, disposes them all when the controller unloads, and exposes `release(sessionId)`. A `SessionIdleReleaser` releases a resident Agent once no follower is attached, no turn is running, and no owned job or live subagent descendant keeps it; `idleReleaseMs`, `idleSweepMs`, and `maxResidentSessions` configure the policy, and zero disables it. A resume admitted during a release waits for that teardown and then resumes a cold Session instead of adopting the Agent being disposed.

Open passively. The Web Client's follow stream no longer requests activation. History pages and live events read persistence and the Session store without an Agent, and the first prompt or command resumes it. The wire field remains, so another carrier may still request a prepared Agent.

Bound the prepared cache. The Web profile sets `preparedSessionCacheSize: 2`.

## Measured

In-process, on one machine, against a stored 292 MB Session of 100,813 events from this Host's own history:

| Case | Read | Heap retained after the read |
| --- | ---: | ---: |
| One cold prepare | 4.6 s | 576 MB |
| Four large Sessions prepared, cache 5 (default) | 13.4 s | 1,687 MB |
| Four large Sessions prepared, cache 1 | 13.6 s | 641 MB |

Activation adds the Agent, its loop, and its registered services on top of the same restored log, and before this change none of it could be released. The change does not make a cold prepare cheaper; it makes residency bounded and releasable.

## Alternatives considered

**Raise the heap ceiling only.** Deployment already runs with `--max-old-space-size=8192`. It defers the crash to a larger heap without changing what stays resident, and Mark-Compact costs more at the larger ceiling.

**Restart the Host on a schedule.** Bounds residency without releasing anything, interrupts running turns, and hides the retention instead of measuring it.

**Release only on Host idle.** A long-lived Host with one open Session never becomes idle.

**Window the event log now.** Reading only the page window from persistence is the next change under [the synchronous-read decision](2026-09-09-deprecate-synchronous-session-event-reads.md). It changes the read path and every prepared-Session consumer, so it does not belong in the change that introduces ownership and bounds.

## Consequences

An idle Session becomes cold again, and its next prompt pays the prepare cost (4.6 s for the Session above) before the turn starts. The Client shows opening and sending states for that interval. A Session released while a Client still holds a history stream is not released at all: followers retain it.

Residency is now bounded by the composed policy rather than by how many Sessions a user has visited, and both bounds are configurable and measured by the existing Host sample fields.
