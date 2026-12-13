# Background execution in Pi

These source snapshots informed the parallel job work. Each link pins the
revision checked out under `.scratch/research/<owner>/<repo>`. To reproduce
a checkout, clone the linked repository and run `git checkout --detach <revision>`.
The version comes from that package’s `package.json`. The checkouts are
read-only references for development and stay out of Git, Biome, TypeScript
and the published package.

| Package | Revision | Observation and design choice |
| --- | --- | --- |
| [jszaday/pi-bg 0.3.0](https://github.com/jszaday/pi-bg/blob/81947cafb6d65174a368f6994941e19715bb4072/src/core/notify-policy.ts) | [`81947cafb6d6`](https://github.com/jszaday/pi-bg/commit/81947cafb6d65174a368f6994941e19715bb4072) | A timer groups pending completions and teardown discards the batch. Pair a fixed window with an interruptible [wait](https://github.com/jszaday/pi-bg/blob/81947cafb6d65174a368f6994941e19715bb4072/src/core/wait.ts). |
| [Barty13/pi-wake-jobs 0.1.7](https://github.com/Barty13/pi-wake-jobs/blob/e2d127a62ee3f917807c09d7a52c027f6a9d48e4/jobs.ts) | [`e2d127a62ee3`](https://github.com/Barty13/pi-wake-jobs/commit/e2d127a62ee3f917807c09d7a52c027f6a9d48e4) | An explicit collection removes a job from the pending wake. A cancelled owner can leave work queued for the next run. |
| [pifydev/shell-background 0.7.0](https://github.com/pifydev/shell-background/blob/2742cdf1339110003925719b7e90e931bd47bce9/extensions/shell-background.ts) | [`2742cdf13391`](https://github.com/pifydev/shell-background/commit/2742cdf1339110003925719b7e90e931bd47bce9) | Per-job waiter counts protect concurrent collectors. A print-mode process can end before any later wake arrives. |
| [ian-pascoe/pi-termctrl 0.9.4](https://github.com/ian-pascoe/pi-extensions/blob/395456f9d371e732668b65f8a472f81a0eaf70c2/packages/pi-termctrl/src/terminal-tools.ts) | [`395456f9d371`](https://github.com/ian-pascoe/pi-extensions/commit/395456f9d371e732668b65f8a472f81a0eaf70c2) | Multi-terminal waits distinguish steering from a deadline. Report which tasks are still running on both paths. |
| [TianZuo555/pi-background-terminals 0.7.0](https://github.com/TianZuo555/pi-extensions/blob/7420e680f48bd738533428a3ef017fbeebc71327/packages/pi-background-terminals/src/completion-batcher.ts) | [`7420e680f48b`](https://github.com/TianZuo555/pi-extensions/commit/7420e680f48bd738533428a3ef017fbeebc71327) | A maximum delay limits a quiet-period timer. Use a fixed deadline here. [Log reads](https://github.com/TianZuo555/pi-extensions/blob/7420e680f48bd738533428a3ef017fbeebc71327/packages/pi-background-terminals/src/log-read.ts) show how byte offsets support independent readers. |
| [iamwrm/pi-unified-exec 0.13.1](https://github.com/iamwrm/pi-unified-exec/blob/1baa4161f3d556af9f3eb9ae26219983b5cfe96d/src/collect.ts) | [`1baa4161f3d5`](https://github.com/iamwrm/pi-unified-exec/commit/1baa4161f3d556af9f3eb9ae26219983b5cfe96d) | Exit, timeout and interruption race with per-call cleanup. Separate collection from the decision to deliver a completion. |
| [signalridge/pi-background 1.7.2](https://github.com/signalridge/pi-extensions/blob/210b865194ee7a902cbbe4f9db474c399009a571/packages/pi-background/src/ownership.ts) | [`210b865194ee`](https://github.com/signalridge/pi-extensions/commit/210b865194ee7a902cbbe4f9db474c399009a571) | Bind the owner to its session and check freshness before delivery. [Notifications](https://github.com/signalridge/pi-extensions/blob/210b865194ee7a902cbbe4f9db474c399009a571/packages/pi-background/src/notifications.ts) track wake identity across retries. |
| [Jawfish/pi-background-tasks 0.1.0](https://github.com/Jawfish/pi-background-tasks/blob/89997e2f3ce763397f03b0b947791d3f1989fbe9/service.ts) | [`89997e2f3ce7`](https://github.com/Jawfish/pi-background-tasks/commit/89997e2f3ce763397f03b0b947791d3f1989fbe9) | Session-bound subscriptions return an unsubscribe function. Keep output positions separate for consumers that may observe the same event. |
| [dis446/pi-bg-tasks 1.0.1](https://github.com/dis446/pi-bg-tasks/blob/80fc81235a2121f9d5429cee3b40162ce52146b1/core.ts) | [`80fc81235a21`](https://github.com/dis446/pi-bg-tasks/commit/80fc81235a2121f9d5429cee3b40162ce52146b1) | Progress and stall tracking can expose activity. A recent sanitized line and elapsed time work without parsing any particular build format. |
| [cyzlmh/pi-bg-tasks 0.1.4](https://github.com/cyzlmh/pi-extensions/blob/b9cf1c59482b165a0fc2cc88f1f64eae74d79576/pi-bg-tasks/extensions/bg-tasks/ui.ts) | [`b9cf1c59482b`](https://github.com/cyzlmh/pi-extensions/commit/b9cf1c59482b165a0fc2cc88f1f64eae74d79576) | The compact UI shows ten recent terminal jobs. Keep the full registry so a hidden ID remains usable. |
| [ismailsaleekh/pi-background-tasks 2.6.12](https://github.com/ismailsaleekh/pi-background-tasks/blob/e9d24fe2b4e088e3f7a62699f1735489e63917ee/src/core/reload-shell-owner.ts) | [`e9d24fe2b4e0`](https://github.com/ismailsaleekh/pi-background-tasks/commit/e9d24fe2b4e088e3f7a62699f1735489e63917ee) | Reload uses an explicit ownership handoff. Retain process-local state through reload while keeping restart recovery outside the session contract. |

## Scope

Pi’s [extensions API](https://docs.pi.dev/latest/extensions) provides the
session lifecycle, steering and widget hooks. The [shell settings](https://docs.pi.dev/latest/settings)
apply to commands that run in the foreground or background. A bounded wait
lets [codemode](https://docs.pi.dev/latest/codemode) coordinate dependent work
without timers. The runtime probe checks delivery with a deterministic model.

The extension continues to own only the groups it launches. Interactive
terminals, process adoption, persistent daemons, delegated agents and
cross-session recovery are outside this design.
