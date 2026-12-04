# Agent Note: WebSocket heartbeat inactivity timeout

Status: implemented

[English](2026-12-04-websocket-heartbeat-inactivity-timeout.zh.md) | 中文

## Problem

The WebSocket heartbeat used one two-second interval for both keepalive traffic and peer-liveness detection. Two missed heartbeat rounds could terminate an otherwise usable connection within roughly four to six seconds under event-loop or network delays, causing visible reconnect churn.

## Decision

`websocketHeartbeatIntervalMs` retains its two-second default and controls only Ping cadence. `websocketHeartbeatTimeoutMs` independently controls peer-liveness detection and defaults to 30 seconds. The Host records Pongs, inbound frames, and qualifying downlink write completions as activity and terminates a socket only after the complete inactivity window elapses. A deferred final check permits activity arriving after the timeout scan to keep the connection.

## Alternatives considered

**Enlarge the existing heartbeat interval.** This would tolerate slower peers but also reduce keepalive frequency, risking idle connection expiration in intervening proxies and network layers.

**Remove liveness termination.** The existing Connection recovery loop would restore a failed carrier, but a silently blackholed WebSocket could otherwise remain indistinguishable from a live idle connection.

## Consequences

Idle intermediaries continue to observe frequent WebSocket control traffic while short-lived event-loop and network stalls no longer force reconnection. A blackholed peer without TCP or browser-offline detection can now take approximately 30 seconds to trigger connection recovery instead of several seconds.

## Testing

The mux tests use a real WebSocket and a controlled clock to prove that an unresponsive peer survives multiple Ping rounds until the configured timeout, then terminates. They also cover Pongs arriving before the deferred final check and inbound and qualifying downlink activity. Gateway configuration tests cover the 30-second default, maximum accepted value, and invalid values. A browser-to-Host reproduction captured Host termination followed by Client retry logging before this decision; ordinary page, model-turn, and tool-call runs established the no-fault baseline.
