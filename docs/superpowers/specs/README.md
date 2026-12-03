# m-pi 设计文档

- [项目总目标与设计原则](2026-11-22-m-pi-goals.md)：长期目标、功能对齐的定义、RPC/扩展/SDK 边界、能力版图（V1/V2/不做/待定）。
- [V1 设计](2026-11-22-m-pi-v1-spec.md)：V1 范围、产品设计、技术设计、测试与验收。
- [旧版合并草案](2026-11-22-m-pi-web-console-design.md)：拆分前的完整草稿，保留参考，不再维护。
- [前端功能基线](2026-12-03-m-pi-frontend-feature-inventory-design.md)：现有前端的全部功能、当前实现方式与手机端判断；手机端重构与桌面端重做的对照清单。
- [手机端前端设计](2026-12-03-m-pi-mobile-frontend-design.md)：core/desktop/mobile 三层结构、抽屉与全部手机界面规格；可点原型见 [assets/2026-12-03-m-pi-mobile-prototype.html](assets/2026-12-03-m-pi-mobile-prototype.html)。
- [手机端前端实现计划](../plans/2026-12-03-m-pi-mobile-frontend.md)：12 个任务的逐步实施计划。

约定：

- 总目标尽量稳定；V1 spec 只写 V1，不要把 V2 功能塞进去。
- 能力版图里标为 V2 / 不做 / 待定的项，不进入 V1 验收。
- 每次升级 pi 时，对照 TUI 的 slash commands、keybindings 和能力版图检查，避免功能悄悄退步。