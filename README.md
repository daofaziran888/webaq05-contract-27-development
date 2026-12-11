# 合同审阅编辑台

编辑合同条款，批注风险点与修改建议，保存后可按版本对照审阅结果。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

使用 Node.js 22.22.2 或更高的 22.x 版本。

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 条款编辑 | `clause` | 条款编辑 | 条款标题、条款正文、文档编号 |
| 风险标注 | `risk` | 风险标注 | 条款编号、风险等级、风险说明 |
| 修改建议 | `revision` | 修改建议 | 条款编号、原条款摘录、修改后文本 |
| 版本对照 | `diff` | 版本对照 | 文档编号、旧版编号、新版编号 |
| 签约主体 | `party` | 签约主体 | 主体名称、统一信用代码、法定代表人 |
| 审批流转 | `approval` | 审批流转 | 文档编号、审批节点、审批意见 |
| 合同模板 | `template` | 合同模板 | 模板名称、适用类型、默认条款 |
| 谈判记录 | `negotiation` | 谈判记录 | 文档编号、对方立场、我方回复 |
| 签署登记 | `signing` | 签署登记 | 文档编号、签署方式、签署日期 |
| 归档管理 | `archive` | 归档管理 | 归档编号、保存期限、归档位置 |
| 补充协议 | `amend` | 补充协议 | 主合同编号、补充内容、生效条件 |
| 到期提醒 | `expiry` | 到期提醒 | 文档编号、到期日期、续约意向 |
| 争议记录 | `dispute` | 争议记录 | 文档编号、争议条款、当前状态 |
| 见证记录 | `witness` | 见证记录 | 见证编号、见证人、见证日期 |
| 合规审查 | `compliance` | 合规审查 | 文档编号、审查结论、审查日期 |
| 用印登记 | `seal` | 用印登记 | 印章类型、用印日期、用印事由 |
| 案件交接 | `handover` | 案件交接 | 文档编号、交接律师、接手律师 |
| 审阅汇总 | `summary` | 审阅汇总 | 总体评价、关键风险、汇总结论 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `contract-review-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 合同材料流转

从侧栏进入“合同材料流转”。可从条款编辑里整理已核准条款，也可载入示例、粘贴 JSON 或选择本地文件。材料由合同编号、版本、交付对象和带阅览范围的段落组成。审阅记录同时保存经办原件和交付预览；签发后从“签发和归档”下载独立交付件、登记收件回执及归档。交付件只保留明确标为“对方可阅”的段落。当前工作台使用同一浏览器保存经办台账，交付件通过下载交接。收件人可在“交付件查验”中打开下载件并生成回执文件。经办人将回执载入对应签发记录后，可核对回执是否对应同一份正文再归档。收件人也可以选中交付件的一段正文并回传修订。经办人将回传载入原签发件，可创建待审阅的后续版本。已签发件仍供回查。同一交付对象的多份签发件可登记为交接批次。收件人从交接包选择其中一份查阅，回执仍对应具体签发件。

## 生产发布交接

在 `frontend` 中从同一次生产构建拆出公开目录、私有调试资料和交接清单。交接目录可放在项目外。

```bash
INTERNAL_DEBUG=1 npm run build
node scripts/release-set.mjs pack R1 dist ../out/R1
node scripts/release-set.mjs verify ../out/R1
```

部署人员将 `../out/R1/public/` 交给静态站点，两处入口为 `index.html` 和 `desk.html`。`release.json` 与 `private/` 随内部交接保存。排障人员先核对交接清单，再使用 `node scripts/release-set.mjs sources ../out/R1 <公开脚本相对路径>` 查看本次发布的源码清单。故障单已有生产脚本路径及从 1 开始的行列时，用 `node scripts/release-set.mjs trace <交接目录> <公开脚本相对路径> <行> <列>` 核对私有源码位置。`dist/` 是构建中间目录。

内部值班员可用 `compare` 对比两次已校验的发布交接，清单分别显示同路径公开文件和私有映射的增删与变化。用 `locate` 在交接目录的上级目录按生产文件路径及 SHA-256 找候选版本。同一脚本可出现于多个版本，命令会返回所有匹配交接，供值班员结合故障来源核对。

值班员完成公开站点部署后，可用 `deploy` 登记一份指向该交接目录的发布回执。故障单用 `report` 登记实际部署回执、公开脚本及行列，再用 `resolve` 读取私有调试资料并保存定位结果。用一次独立的发布回执区分同一交接包在两个渠道的运行记录。

## 现场简报故障的位置纠正

现场原报常常先把简报单上的行列登记进故障单，事后核对才发现该位置越出生产脚本，或因行列落在压缩代码里而没有源码坐标。这类情况保留原故障号补办，不另开新单；原报、迟到补报和正式位置各自成卷，复核时逐份回看。

```bash
# 登记现场补报（保留原故障号，位置可与原报不同；可标为已获准用于初查）
node scripts/release-set.mjs supplement <值班档案> <原故障号> --line 18 --column 5 --approved-for-initial --note 现场交回

# 把这份补报认定为该单的一次纠正；纠正只认一次，后来的补报只能留档
node scripts/release-set.mjs correct <值班档案> <原故障号> --line 18 --column 5 --supplement SUP-INC-1-1

# 查看详情；初查与正式位置属于私有位置，只有本单人员能领取
node scripts/release-set.mjs detail <值班档案> <原故障号> --by 报修人 [--credential IC-INC-1]
```

**初查路线**：本班先用纠正后的补报出初查凭据，报修人点收后按交班清单移交，正式结案仍待负责人。

```bash
node scripts/release-set.mjs issue-initial <值班档案> <原故障号> --by 值班员甲
node scripts/release-set.mjs receive-initial <值班档案> <原故障号> --by 报修人 --credential IC-INC-1
node scripts/release-set.mjs handover-initial <值班档案> <原故障号> --to 接班人 --from 报修人 --credential IC-INC-1
```

已出初查时凭实发凭据核对先前位置；没有点收凭据、只留一张待核的单不能交班，也不能结案。

**转派路线**：本班把原单直接转给能阅览另一份班组记录（`team-note`）的负责人，负责人从自己的清单接手，只出正式位置；此时报修人没有初查位置可领。

```bash
node scripts/release-set.mjs team-note <值班档案> TN-1 <原故障号> 22 4 --readers 负责人周,报修人
node scripts/release-set.mjs assign <值班档案> <原故障号> --to 负责人周 --by 值班员甲 --note TN-1
node scripts/release-set.mjs formal-verify <值班档案> <原故障号> --by 负责人周 --note TN-1
```

负责人用另一份班组记录正式核定后，`resolve` 才按正式位置结案并记下 `positionSource: formal`；两条路线都已出初查或转派时，没有正式核定就不得结案。已办结的单再收到迟到的旧补报，补报会留档但 `correct` 会拒绝覆盖正式位置；各单按各自故障号办理，不能借同一发布回执下的另一张单提前结案。非本单人员查看详情不返回初查与正式位置的私有行列。

