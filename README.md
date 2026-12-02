# 薄膜双光路线扫工作台

工艺人员用同一段薄膜的直射与斜射相机读数定位划痕，并核对每个报警的测量来源。程序在 CPU 上离线运行。验收使用本地合成读数。

## 运行

使用 Node.js 22.16 以上的 22 系列和锁定依赖。

- `npm run build` 编译程序。
- `npm test` 检查输入边界、数值和完整工作流程（含更正链、增量等价与分裂/合并对应）。
- `npm run acceptance` 通过独立服务进程重放合成线扫，核对亮划痕、暗划痕和眩光。
- `npm run corrections` 在项目内回放重复更正、过时更正、删桥分裂与补桥合并，并逐版核对指纹。
- `PORT=8080 FILM_DB=./film.sqlite npm start` 启动仅监听回环地址的工作台。`FILM_DB` 缺省时使用内存库。
- `npm run inspect -- --help` 查看离线命令。跨命令保留记录时传同一个 `--db` 路径。

## 数据与坐标

标定的顶层字段为 `id,width,stride,maximumRows,cameras,background,fusion,filters`。每台相机声明光路、横向起点和列间距、纵向固定编码偏移、可信度及原始计数上下限。每列记录暗场、平场、读噪方差和启用状态。每份检测材料包含 `id,setup,firstTick,rows,scans,truth`，一台相机的输入为 `camera,exposure,rows`。每行有编码计数 `tick`、原始计数数组 `counts` 和可选遮挡列 `hidden`。有明确人工标注时，可提供命名响应类型、真值矩形和最小交并比。

横向第 x 格为 [x,x+1)，纵向第 y 格为 [firstTick+y×stride,firstTick+(y+1)×stride)。区域、子窗和标注的右端和下端均不包含。原始一行使用与输出步长相同的固定曝光足迹，按相机纵向偏移定位。相机和响应配置按标识排序，原始行按计数排序，重复计数拒绝。相机贡献位按标定的相机顺序分配。

## 计算

1. 标定强度为 (原始计数−暗场)/((平场−暗场)×曝光)。读出上下限处的计数、遮挡及停用各保留独立原因位。无效计数不参与计算。
2. 按横向与纵向相交比例把原始足迹投影到统一网格。每格按可用交叠质量平均，覆盖权重是累加后截为 1 的质量。重叠曝光不会被解释为精确的几何并集。
3. 同一光路按相机可信度、覆盖率与逆方差融合，单相机权重有限制。两光路均达到覆盖门限时先比较强度差，再在允许范围内等权平均。两路冲突将该格标为无法判定，只余一路时使用该路。
4. 逐行排除当前格，从相邻有效格做两端裁剪的背景估计。有效邻居不足时为未知，背景估计的行内波动加入残差方差。
5. 卷积沿两轴对有效支持质量、信号和方差矩计算，核权重非负且归一化。按亮暗极性得到标准化响应。中心不可用或支持质量低的点不进入连通区域。方差传播近似地视源样本、重叠投影后的网格和背景估计为独立，标准化响应是比较量。
6. 每个弱阈值的四连通区域须含强阈值种子。报告保存行跨度，真值匹配按这些跨度计算交并比，并确定最大数量的一对一对应。当标注少于半数格可观察时单独列为未知。未匹配的区域供人员复核，单独列示。

网格最多 131072 格，单次查询最多 4096 格。子窗以 `null` 表达未知测量，0 始终是可出现的读数。原因位按 1、2、4、8、16、32、64、128、256 分别表示停用、遮挡、读数太低、饱和、足迹空缺、覆盖不足、双路冲突、背景不足、卷积不可用。位可组合。在其他数据足够时，可用的结果也可能携带一个被剔除来源的原因。

## 报告与复查

SQLite 保存规范化标定、原始计数及报告的 SHA-256 指纹。同一标识同一输入可重试，同一标识输入变化返回冲突。复查重放计算并比对报告指纹。重新标定时使用新标识，在同一原始线扫和物理网格上与原标定比较。报告显示每个阶段失去支持的格数、共同有效格中的数值变化、区域重合与真值状态变化。候选标定不会覆盖原记录。区域之间的复查匹配按初始区域顺序择取最大且仍可用的交并比，适合定位变化。真值一对一则使用增广路径。

- `POST /setups` 登记标定，`GET /setups/{id}` 读取。
- `POST /runs` 执行检测，`GET /runs/{id}` 读取封存报告。
- `GET /setups/{id}/runs?after={id}&limit=20` 逐页查找片段。
- `GET /runs/{id}/replay` 验证并重放。
- `GET /runs/{id}/tile?stage=consensus&left=0&top=0&width=2&height=2` 查看指定阶段已观察和无法判定的格。
- `GET /runs/{id}/evidence?filter=Bright&region=Bright-39` 查看区域中每台相机是否有读数、参与共识的位置和光路差。
- `POST /runs/{id}/diagnostics` 接收 `window,biasLimit,minimumPairs,minimumRun,dispersionFloor`。行列偏差以两路都可用的直接差值作中位数，长段报告保留原编码位置；窗口边界内合并同类且相机来源相同的区间。
- `POST /runs/{id}/compare` 接收 `candidate,limits`。限值对象包含 `intensityTolerance,responseTolerance,maximumCoverageLoss,maximumChangedFraction,minimumRegionOverlap`。

## 更正与修订

已交接的报告不可变。每份报告（run）同时是一个片段族的根，后续更正产生指向同一标定、同一物理网格（`firstTick/rows/stride`）的修订链；旧报告与其原始材料仍按各自 SHA-256 指纹重放。

### 提交更正

`POST /runs/{id}/corrections`，路径中的 `{id}` 是复核员手上那版报告。正文：

```json
{
  "reviewer": "Beryl",
  "note": "补传漏掉的桥接线；撤回串卷行",
  "ops": [
    { "kind": "add", "camera": "Direct", "row": { "tick": 130, "counts": [1100], "hidden": [] } },
    { "kind": "remove", "camera": "Oblique", "tick": 160 },
    { "kind": "replace", "camera": "Direct", "row": { "tick": 110, "counts": [1100], "hidden": [] } }
  ]
}
```

- `add` 补传基材料中不存在的原始行（漏掉的线）；`remove` 撤回已登记行（串卷的线）；`replace` 用同 `tick` 的新读数替换既有行。一次更正可混合三类操作，按 `(相机,tick)` 定位，同批不得重复操作同一行。
- 校验与写入在一个 SQLite 事务内完成：任一操作非法或计算失败都整体回滚，片段头保持上一版本。
- 更正指纹是规范化操作的 SHA-256。同一 `(片段, 所基于报告, 指纹)` 的重复提交（含换连接句柄、进程重试）返回 `200` 与既有修订（`duplicate:true`），不再生成版本；成功提交返回 `201`。
- 两名复核员从同一报告提交**不同**更正时，只有片段当前头对应的提交成功并推进头；另一份返回 `409`，正文 `code:"stale-correction"` 且携带 `current`（当前版本身份与完整封存报告）和 `latestCorrection`。复核员读取当前版本后，把更正基于新的头报告重新提交即可。
- 成功响应是完整修订包：`correction`（记录标识、复核员、操作、指纹）、`revision`（新 run 身份、`parent`、输入/报告指纹）、标准 `report`（更正后材料的完整报告）、`computationRange`、`regionRange` 与 `correspondence`。
- `GET /runs/{id}/corrections` 列出该片段的更正目录；`GET /runs/{id}/lineage` 返回根报告、当前头与目录；`GET /corrections/{correctionId}` 取回任一更正的范围、对应关系与修订报告。离线命令：`npm run inspect -- --db film.sqlite correct <run-id> correction.json`、`corrections <run-id>`、`lineage <run-id>`、`correction <correction-id>`。

### 受影响范围与增量计算

响应同时给出两类范围：

- `computationRange`：局部光学计算实际刷新的矩形并集（`rects`、包围盒 `bounds`、`recomputedCells/gridCells/fraction`）与分阶段 `stages`。核心矩形来自每条变更行的固定曝光足迹按相机 `yOffset` 投影到的输出格（偏移足迹可压到相邻行；横向覆盖该行全部相机列）。传播外扩取闭包：背景估计的横向 `radius` 邻域，以及每个响应滤波器水平/垂直卷积核半径；多滤波器取各自半径分别外扩。日常几条线的更正只重算这个带状闭包，不把整段送入光学算子。
- `regionRange`：对每个响应类型，凡与计算包络有像素交叠或参与变化对应关系的区域，都取**全局四连通标注**得到的完整边界矩形；`tracedToBoundary:true` 表示缺陷范围一直追到实际连通边界，因此撤掉弱连接桥导致的分裂、远端分支失去唯一强种子而消失、补线导致的合并都不会被局部窗口截断。

增量路径与更正后全部材料的独立全量计算共用同一套逐格算子原语；修订 run 的报告指纹由全量 `GET /runs/{revisionId}/replay` 重新计算核对，`tests/corrections.test.ts` 对补线、撤线、替换、相机偏移加非单位核、双光路夹具等场景断言增量报告与全量报告 JSON 逐项一致。

### 区域与真值对应

`correspondence` 按响应类型给出旧区域到新区域的像素证据对应：

- 每条 `edges` 记录 `sharedPixels`、双方像素数、交并比、覆盖率和确定性的见证坐标 `witnesses`；组内还有 `beforeOnlyPixels/beforeOnlyWitnesses`（例如被撤桥的断连格）与 `afterOnly*`（补线长出的格）。
-  bipartite 像素交叠图的连通组分类为 `unchanged`（像素集合完全一致）、`resized`（一对一但形变）、`split`（一旧对多新）、`merge`（多旧对一新）、`complex`（多对多重组）、`removed`（旧区域消失）、`added`（新区域出现）；`filters[].split/merge/unchanged/removed/added/resized/complex` 已分开，直接交复核员。
- `truth` 逐标注给出同一坐标下新旧匹配的状态、区域、IoU 与两侧竞争候选（含增广路径一对一分配的结果）；拓扑变化引起的竞争重分配（如跨两段的长标注在合并/分裂间改配）在 `summary.truthReassigned` 计数。

### 合成回放验证

`npm run corrections` 用 24×7 合成桥接场景经 HTTP 完整回放：基报告有上下两段强划痕、中间缺一条弱桥线；补桥后两段合并（局部仅重算 24/168 格）；重复补桥返回同一修订；另一复核员的不同更正收到 409 与当前合并版；基于合并版撤桥得到 `split` 且断连证据为 `{x:10,y:3}`；再基于分裂版补回连接生成新的合并修订。四个修订（含原始报告）逐一通过 replay 指纹核对，片段链保留 3 条更正。`npm test` 中的 `tests/corrections.test.ts` 另覆盖事务回滚、跨句柄/重启持久化、CLI 之外的全部存储与 HTTP 语义。
