# Agent Note: 为已激活与已准备的 Session 限定 Web Host 常驻内存

Status: implemented

[English](2026-11-30-bounded-web-host-session-residency.md) | 中文

## Problem

Web Host 在持有某个 Session 期间会把它完整的事件日志留在内存里。有两个彼此独立的所有者这样做，且都没有上界。

Client 的事件流用 `activate` 发起 `session.follow`，因此打开一个 Session、或刷新后恢复一个 Session，都会为它 resume 一个 Agent。`ApiSessionAgentController.resolveObservedAgent` 丢弃了返回的 `AgentHandle`，因此后续没有任何所有者能释放这个 Agent：一个 Session 从第一次被打开起就常驻，直到进程重启。

`session-query` 里的 prepared Session 缓存另行保留了它准备过的每个冷 Session，最多五个，按持久化 revision 作为键。

在出厂 Web profile 上测得：Host 堆中位数 2.55 GB、峰值 4.34 GB，而这台机器的 V8 默认上限是 4.5 GB。接近上限时出现 1.2-2.2 s 的 Mark-Compact 停顿，mutator utilization 低至 0.06，最差区间里 GC 占墙钟 9-29%，三天内三次 `Reached heap limit`。重启后曲线重现：浏览器恢复几个大会话时，堆在四十秒内从 0.5 GB 升到 3.1 GB。

## Decision

保留句柄。`ApiSessionAgentController` 保留它每次 resume 得到的 `AgentHandle`，在控制器卸载时全部释放，并暴露 `release(sessionId)`。`SessionIdleReleaser` 在既无 follower、又无进行中 turn、且没有所属 job 或存活 subagent 后代时释放常驻 Agent；`idleReleaseMs`、`idleSweepMs`、`maxResidentSessions` 配置该策略，取零即关闭。释放进行中到达的 resume 会等待该 teardown 完成，然后以冷态重新 resume，而不是接管正在被销毁的 Agent。

被动打开。Web Client 的 follow 流不再请求激活。历史分页与实时事件读取持久化和 Session store，不创建 Agent，首个 prompt 或命令才 resume 它。wire 字段保留，其它载体仍可请求预先准备 Agent。

限定 prepared 缓存。Web profile 设置 `preparedSessionCacheSize: 2`。

## Measured

在同一台机器、同一进程内，针对本 Host 自己历史中一个 292 MB、100,813 事件的已存储 Session：

| 情形 | 读取 | 读取后保留的堆 |
| --- | ---: | ---: |
| 单次冷准备 | 4.6 s | 576 MB |
| 四个大会话依次准备，缓存 5（默认） | 13.4 s | 1,687 MB |
| 四个大会话依次准备，缓存 1 | 13.6 s | 641 MB |

激活会在同一份已恢复日志之上再叠加 Agent、其 loop 与注册的服务，而本次改动之前这些都无法释放。本改动并没有让冷准备更便宜，它让常驻内存变得有界且可释放。

## Alternatives considered

**只抬高堆上限。** 部署已使用 `--max-old-space-size=8192`。它把崩溃推迟到更大的堆，不改变常驻内容，而且更大的上限下 Mark-Compact 更贵。

**按计划重启 Host。** 能限制常驻内存但不会释放任何东西，会打断进行中的 turn，并把内存保留藏起来而不是测量它。

**只在 Host 空闲时释放。** 长期运行且只打开一个 Session 的 Host 永远不会空闲。

**现在就做事件日志窗口化。** 只从持久化读取页窗口是[同步读取决策](2026-09-09-deprecate-synchronous-session-event-reads.zh.md)之后的下一步；它改变读取路径与每个 prepared Session 的消费者，因此不适合放进引入所有权与上界的这个改动。

## Consequences

空闲的 Session 会重新变冷，它下一个 prompt 要先付出准备成本（上例为 4.6 s）再开始 turn；Client 在这段时间显示打开与发送状态。Client 仍持有历史流时该 Session 不会被释放：follower 会保留它。

常驻内存现在由组合出来的策略限定，而不是由用户访问过多少 Session 决定，两个上界都可配置，并由现有的 Host 采样字段度量。
