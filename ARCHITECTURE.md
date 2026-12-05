# 架构说明

## 设计原则

1. **学习与生成解耦**：学习产出纯 JSON（`styleBible` + `slice.json`），生成只消费 JSON，不依赖某次对话。
2. **每一层都能单独跑**：切片、标注、归纳、提示词、提交生成都是独立函数，Agent 只是调度器。
3. **可恢复**：逐镜分析每完成一镜就落盘；H3 先创建任务再轮询，`videoId` 会写回分镜。
4. **费用边界明确**：`build_shot_prompt` 不花钱；`generate_shot` 必须 `confirmed=true`；已提交未完成的任务只能用 `resume_shot` 接回，避免二次计费。
5. **零运行时依赖**：Bun 自带 HTTP、spawn、文件与 WebSocket/Stream；只有 devDependencies。

## 请求生命周期

```
浏览器 POST /api/projects/:id/chat
        │
        ▼
 runAgentTurn (agent/loop.ts)
        │  system prompt = 角色规则 + 项目快照 + 能力状态
        ▼
 OpenAI 兼容 /chat/completions (工具调用)
        │
        ├── 文本 ──▶ SSE message
        └── tool_calls
                │
                ▼
        executeTool (agent/tools.ts)
           ├─ study_reference_video → learn/study.ts
           ├─ plan_shots / build_shot_prompt → generate/prompt.ts
           ├─ generate_still → providers/image.ts
           └─ generate_shot → providers/video/index.ts（icompify / 本地网关）
                │
                ├── progress ──▶ SSE progress
                ├── 状态变化 ──▶ SSE state（右侧面板刷新）
                └── 结果 JSON ──▶ 回填给模型
        │
        ▼
 下一轮模型调用，直到无 tool_calls
```

SSE 事件：`message`、`message_start` / `message_delta` / `message_end`（助手流式正文）、`tool_start`、`progress`、`tool_end`、`state`、`error`、`ping`、`done`。心跳每 15 秒，防止代理断流。流式优先；网关在收到任何增量前就失败时回退整段 `message`。

上传链路：浏览器 `POST /api/projects/:id/uploads`（multipart，最多 6 个；也接受 `application/json` 的 `{ urls }` 由服务端代下载）→ 写入 `assets/uploads/` 并登记 `AssetRecord(kind=upload)`；聊天消息携带 `attachments`，发给模型前转成项目内路径文本块，模型再用 `set_shot_references` 绑定到分镜。

拖拽与粘贴：整个窗口都是投放区（`web/src/App.tsx` 的 window 级 dragenter/dragover/drop 监听 + `.dropOverlay` 提示），从其它应用拖进来的**文件**走 multipart，只有链接（`text/uri-list` / `<img src>` HTML）时走 JSON `{ urls }` 由服务端下载；截图工具 Cmd+V 也走同一条文件链路。为防止「拖个链接进来」变成内网跳板，服务端对 URL 上传做 SSRF 校验（拒绝本机/内网/IPv6 字面量，手动跟随最多 3 次跳转并逐跳复校验），并按 Content-Type 限制 `image/*`（不含 SVG）与 20MB 上限；落地文件记录 `meta.sourceUrl`。

## 学习管线

### 1. 切片 `learn/slice.ts`

- `ffprobe` 读取时长、尺寸、帧率、音轨。
- 切点检测：`ffmpeg -vf "select='gt(scene,0.32)',metadata=print:file=-"`，解析 `pts_time` 与 `lavfi.scene_score`。
- 过滤：距上一刀 < `minShotSeconds` 的切点丢弃；超过 `maxShots` 退化为等分切片（ACT 注释标明了这个上限）。
- 每镜产物：
  - `frame.jpg`：镜头中点，960 宽；
  - `sample1..3.jpg`：15% / 50% / 85%，640 宽，供视觉模型比较运动；
  - `clip.mp4`：按镜头边界重编码，供 Ref2VA 当参考视频；
  - 整片 `audio.m4a`。
- 写入 `learning/slice.json`（`SliceManifest`）。
- 原始切点 `{ time, score }[]` 一并返回给测量层（score 不在 `buildBoundaries` 里丢掉）。

### 1.5 客观测量 `learn/measure.ts`

- 插在切片与标注之间；失败只写 `learning.warning`，不拖垮整次学习。
- 每镜对已有关键帧做 8×6 RGB 网格 → palette / luma / contrast（4-bit 量化计频，ACT：非感知聚类）。
- 全片：沿用 slice 的 cuts（含 score）+ `cutsSource`、时长分布、silence、loudness（无音轨则跳过音频项）。
- **禁止**再跑一遍 `detectCuts`。
- 完整数据只进 `learning/measure.json`；**不**写入 `StyleBible`（避免 normalize/compact/pack 幽灵字段）。
- `build_shot_prompt` / `composeShotPrompt` 直接读 measure，把色板与亮度锚点注入 style 段。

### 2. 逐镜标注 `learn/annotate.ts`

- 每个镜头一次视觉模型请求（多图按时间顺序），要求严格 JSON。
- 字段：景别、角度、运镜、灯光、调色、构图、镜头感、主体、服装、场景、动作、表情、对白、声音、描述、`h3ShotBlock`、风格标签。
- 只有单帧时强制 `movement = unable to determine`，避免模型编造运镜。
- 使用 `learning.annotationConcurrency`（默认 3，范围 1–8）做有限并发；每镜仍各自重试一次。
- 多 worker 共享标注清单，但通过单一串行写链落盘；原子写临时文件名带随机 UUID，避免并发写互相覆盖。
- 单镜最终失败只记入失败列表，不阻断其它镜头；若全部镜头都未标注才使学习失败。
- 同源失败/部分成功后的重试复用原 `slice.json` 与已有测量，只补未标注镜头，不重建切片目录；换片或 `force=true` 才重新切片。待补镜头 id 同时记录在 `learning.annotationFailures`。

### 3. 归纳 `learn/distill.ts`

- 把逐镜标注压缩成观察记录，文本模型输出：
  - `style`（含统一的 `stylePrefix`）、`characters`、`locations`、`cameraGrammar`、`rhythm`、`prompting`、`sound`。
- 参考镜头 id 必须来自真实 manifest；角色/场景的 `refImages` 由 id 映射到关键帧。
- 无法映射时按主体/场景文本做弱匹配，仍失败则留空。
- 归纳失败回退到规则版（频率统计），保证切片与标注结果不浪费；`learning.warning` 记录原因。
- 输出 `learning/styleBible.json`、`learning/styleBible.md`，并保存到 `data/library/packs/` 供其它项目套用。

### 4. 技能抽取 `learn/skills.ts`

学习完成后自动执行，把「这部片是什么样」提炼成「以后遇到类似镜头怎么做」：

- 一次文本模型调用，输入风格圣经 + 逐镜观察 + 已有技能摘要，输出最多 6 条候选技能（kind、中文规则、英文 prompt fragment、适用/避免条件、证据镜头）；优先合并，勿重复新建。
- 与已有技能做相似度匹配（标签 Jaccard + 文本 Jaccard + prompt fragment Jaccard，阈值约 0.42）；相似则合并证据与标签，版本 +1；否则新建 candidate。更低的近义对可由 `review_skill_duplicates` 建议人工确认。
- 复制证据关键帧到 `data/skills/<id>/evidence/`，项目删除后技能仍可读。
- LLM 失败退回规则版：运镜语法、灯光、调色、节奏、风格前缀、避坑清单。
- 技能抽取失败不影响学习结果，只写 warning。
- **出图技能**由 `learn/stillSkills.ts` 直接从风格圣经派生（不额外调模型）：定妆照基准（全身完整 + 无缝背景 + 中性光）、场景照基准（空景 + 陈设层次）、出图避坑（文字/水印/裁切）。它们走同一套证据、合并与反馈管线，只是 `kind=still` / `appliesTo=["still"]`。

### 技能作用面（video / still）

`Skill.appliesTo` 决定技能能进哪种提示词：`video` = H3 分镜提示词，`still` = 定妆照 / 场景照的出图提示词。

- 老技能没有这个字段时按 kind 推断：`camera / rhythm / sound / composition / prompt` 只算 `video`（构图与提示词类技能写的是参考片的具体景别与 H3 锚点，拼进静帧会灌进无关细节）；`still` 只算 `still`；`lighting / color / workflow / avoid` 两端通用。
- `searchSkills(..., { surface })` 与 `skillPromptInjection(skills, { surface })` 都按作用面过滤。
- `generate_still` 不传 `skillIds` 时自动检索（`surface=still`、`kind=still` 优先、人物/场景互斥、忽略无 `promptFragment` 的技能），把片段剥掉重复的 `stylePrefix` 后拼在 `stillPrompt` 之后；技能里的 `avoidWhen` 是「什么情况下别用这条技能」，不是负面提示词，因此不写进图片提示词。出图成功后 `markSkillUsed` 记使用（公开技能只读、不写回）。

### 技能生命周期

```
抽取 → candidate（置信度约 0.32）
  ├─ 新参考片命中 → evidence+1，置信度上升
  ├─ 生成后好评 → active
  ├─ 3 个独立项目证据 → active
  ├─ 差评≥2 且多于正面 → deprecated
  └─ merge_skills → 源技能 deprecated + mergedInto
```

置信度 = 基础 0.32 + 独立项目证据加成（最多 0.25）+ 反馈加成（最多 0.4）。
升降级看的是 `projectId` 去重后的证据项目数，不是证据条数；`markSkillUsed` 只记使用次数、微调检索排序，不进入置信度，也不伪造证据。同一 `projectId + shotId` 对同一技能的反馈覆盖旧评价，不能反复点击刷分。
LLM 自评不直接进入置信度，必须靠独立证据或真实反馈。

Agent 在规划前 `search_skills`、命中后 `read_skill`；`plan_shots` 记录 `skillIds`，`build_shot_prompt` / `generate_shot` 按 `skillIds` 自动注入 `promptFragment` 与 `avoidWhen`。生成定妆照/场景照时 `generate_still` 同样按 `skillIds`（或自动检索）注入出图技能。生成后可由右侧面板或 `record_skill_outcome` 回写反馈；出图技能的 `shotId` 约定写成 `still:<target>:<id>`。

### 为什么用「风格圣经」而不是向量库

短视频生产需要的是**可执行的约束**：身份锚点、服装、场景布局、运镜幅度/速度、光线方向。把它们写成结构化字段，比相似度检索更直接地进入 H3 提示词；同时人也能读懂和修正。

## 小红书下载

```
用户链接/分享文案
  → 提取 URL
  → xhslink.com 短链跟随跳转，尽量拿到带 xsec_token 的完整笔记地址
  → yt-dlp（--cookies-from-browser + Referer + UA + bv*+ba/b + mp4）
  → 解析 VIDEOCOPY_META 输出行拿标题/id/filepath
  → ffprobe 校验
  → 复制进项目 assets/sources/
```

- 浏览器 Cookie 由 yt-dlp 直接读取，本项目不保存 Cookie。
- 失败信息会区分缺 token、未登录、yt-dlp 缺失、私密/删除等情况。
- 学习工具识别到小红书链接时自动先下载，再进入切片管线。

## 生成决策

`generate/prompt.ts:prepareReferences` 按优先级决定模式：

| 条件 | 官方模式 | icompify task / 模型 | 说明 |
| --- | --- | --- | --- |
| 显式 `firstFrame` + `lastFrame` | FL2VA | `fl2va` / `minimax-h3-fl2va` | 精确首尾帧 |
| 显式 `firstFrame` | I2VA | `fl2va` / `minimax-h3-fl2va` | 首帧锚定 |
| 有参考片段 `referenceShotIds` | Ref2VA | `ref2va` / `minimax-h3-ref2va` | 参考图 + 参考视频 |
| 只有角色/场景参考图 | I2VA | `fl2va` / `minimax-h3-fl2va` | 第一张主体参考图当首帧 |
| 都没有 | T2VA | `t2va` / `minimax-h3-fl2va` | 纯文本 |

参考图顺序：角色（`<Subject N>` / `<Picture N>`）→ 场景（`<Picture N>`）→ 参考片段（`<Video N>`）。最多 4 图 / 3 视频，与平台限制一致。

`shot.generationMode` 可以强制模式（`auto` / `t2va` / `i2va` / `fl2va` / `l2va` / `ref2va`）。实测“人物定妆照 + 空场景照”两张参考图走 `ref2va` 时，身份、服装、房间与构图明显比纯文字稳定；纯文字更适合不想依赖图片模型、且允许一定漂移的场景。

时长：分镜允许 1–15 秒整数，H3 常规下限 4 秒。低于 4 秒时 `generate_shot` 默认按 4 秒请求，再用 ffmpeg 裁到目标时长；只有 `experimentalDuration=true` 才把 2/3 秒直接发给平台，用来验证 H3 的短档位。

提示词有两种来源：

1. **LLM 编写**：把分镜、风格圣经、参考标签交给提示词导演模型，要求按官方结构输出；长度超限会再请求一次压缩。
2. **确定性骨架**：任何字段缺失、结构不对、对齐句被改写、或模型调用失败时回退。骨架本身保证结构合法。

校验规则（`validatePrompt`）：字段齐全且顺序正确、对齐句逐字匹配、Ref2VA 必须有六段、长度 ≤ 7000。

### 对照校验 `generate/verify.ts`

- 工具 `verify_shot`：对已 `done` 且有 `video` 的分镜，抽成片帧与参考关键帧/采样帧，一次多图视觉调用（与 `annotate` 同款 `chatJson`，**不**走单图 `describeImage`）。
- 结果写 `ShotPlan.verification`（summary + differences + framePaths）；**不进**技能置信度，**不改** `ShotStatus`。
- 失败时不污染已有 verification。`plan_shots` 按 `shot.id` 合并保留 `verification` / `skillFeedback`。
- `severity=major` 时 Agent 应建议改提示词 → `build_shot_prompt` → 用户确认后再生成；禁止因校验自动重跑计费出片。
- 前端 Plan 卡有「对照校验」按钮；HTTP：`POST /api/projects/:id/shots/:shotId/verify`。

### 学习与渲染都是后台任务

`study_reference_video` 把任务交给 `learn/jobs.ts`，`generate_shot` 交给 `generate/jobs.ts`，都立刻返回 `jobId`，不再把长任务绑在聊天 HTTP/SSE 上。两类任务共享 `/api/projects/:id/jobs` 与 `/jobs/stream`，右侧「任务」面板按 `kind=study/render` 区分。

- 学习任务持有独立 `AbortController`，刷新或关闭页面不会中断切片/标注。
- 学习结束后复用渲染的 Agent 唤醒队列：先插入「后台学习」通知，再在项目空闲时核对风格圣经并汇报。
- 同一项目同时只跑一个学习；同源重复提交复用 running job，换源则明确拒绝。
- 普通聊天写盘遇到盘上更新或仍在运行的学习时，保留盘上的 `learning + styleBible + libraryPackId`；学习层通过 `writeLearning` 显式写自己的进度，避免旧快照把完成状态覆盖回去。
- `reconcileStaleStudyJobs()` 在服务重启时把遗留的 slicing/annotating/distilling 标为 failed 并回填面板；进程内模型请求不能跨重启恢复，但已完成的切片和逐镜标注仍保留，同源重试会续跑。

#### 渲染任务

`generate_shot` 的任务同样持有独立 `AbortController`，由右侧任务面板显示进度。

```
浏览器 POST /chat
  → Agent 调 generate_shot → startRenderJob() 立刻返回
  → 本轮对话结束（用户可继续聊别的事）

浏览器 GET /api/projects/:id/jobs/stream（EventSource；同时承载 job 进度与渲染唤醒的 agent 事件）
  ← 服务端每次进度变化推送 { type: "job", job }

服务端后台
  → generateShot(...) → 轮询 icompify → 落盘
  → mergeShotState() 只合并该镜头字段
```

为什么这么做：

- **不再随浏览器断开而中止**。以前 `AbortSignal` 来自 SSE 流，用户刷新页面就等于取消渲染；现在后台任务持有自己的 `AbortController`，与 HTTP 生命周期无关。
- **进度不占对话气泡**。右侧「任务」Tab 订阅 `/jobs/stream`，气泡里的后台工具卡片只留一行「进度见右侧面板」。
- **完成后会叫醒 Agent**。`running → done/failed/pending` 时先往对话插入「后台渲染」通知，再在项目空闲时自动跑一轮短对话（`[系统通知]` 用户消息对前端历史隐藏），避免用户一直干等或手动催问。
- **对话写盘必须合并渲染字段**。Agent 循环用 `saveProjectMergingRender`，保留盘上已有的 `videoId` / generating / pending / done，避免旧快照把已计费任务抹掉后误报「无平台任务」。
- **并发写盘安全**。`store/projects.ts` 增加按项目串行化的写锁；后台任务用 `mutateProject`（读最新 → 改 → 写），且只合并该镜头的渲染字段，不会用旧快照覆盖对话轮次刚写的内容。
- **重启可恢复**。`reconcileStaleJobs()` 在启动时把盘上遗留的 `status="generating"` 修正为 `pending`（有 `videoId`）或 `failed`（无 `videoId`），配合 `resume_shot` 接回。
- 同一镜头在渲染中重复提交会复用同一个 job，不会并发跑两次。

### 排队、超时与恢复

icompify 的 H3 是共享 GPU 池，`status=queued` 时 `progress` 恒为 0、`inference_time_s` 为 null，排队时长不可控（实测出现过 44 分钟仍未开始推理，而正常情况 144 秒出片）。

分镜状态机因此有一个专门的 `pending`：

```
planned → promptReady → generating → done
                            │
                            ├─ 平台失败 / 素材非法 → failed
                            └─ 本地放弃等待（超时或 client 断开）→ pending
                                                                  │
                                                       resume_shot ┴→ done / failed
```

- `pending` 表示**任务已提交并已计费**，只是本地不再等待。`shot.videoId` 与 `videoCreatedAt` 都会保留。
- `pollVideoJob`（`providers/video/icompify.ts`）被 `generateVideoJob` 与 `resume_shot` 共用：前者创建后调用，后者直接用已有 `videoId` 调用，因此恢复不会新建任务、不重复计费。
- `resume_shot` 用 `videoCreatedAt` 作为计时起点，所以恢复时按任务真实年龄判断超时，而不是从恢复时刻重新计 120 分钟。
- `generate_shot` 遇到 `shot.videoId` 存在且 `status !== "done"` 会直接拒绝，提示改用 `resume_shot`；确实要丢弃旧任务才传 `force=true`。
- `maxWaitMs` 默认 120 分钟，仅作兜底；真正的恢复手段是 `resume_shot`。

### 读图与构图复用

Agent 本身看不到像素，只能通过 `describe_image` 间接读图。实现放在 `learn/describeImage.ts`：

```
describe_image({path | paths, focus?})
  → safeJoin 校验项目内路径 + ffprobe 取真实宽高
  → chatJson(model="vision") 拿结构化构图 JSON
  → 落盘 learning/images/<slug>.json（含 sourceMtimeMs）
  → 返回 subject/shotSize/cameraAngle/composition/lighting/palette/lens + t2vPrompt
```

- **缓存键是「路径 + 文件修改时间 + focus」**：同一张图反复问不重复计费，图片被替换后自动重算。实测首次约 12 秒，命中缓存约 140 毫秒。
- **不传 path 时取最近一张图片素材**，覆盖「用户刚上传就问」的场景；一次最多 3 张。
- 只接受图片扩展名，视频仍走 `study_reference_video`（先切片再逐镜标注）。
- 提示词里是硬性要求：涉及画面内容必须调工具，禁止反问用户「图里是什么」。

### 气泡里展示素材

Agent 不能直接把字节塞进消息，只能让前端渲染项目内文件。约定：助手气泡里的 Markdown 媒体语法 + `/files` 绝对 URL。

- **唯一可用 URL 形态**：`/files/<urlEncode(项目id)>/<项目内相对路径>`。裸相对路径（`assets/stills/x.png`）在浏览器里会解析成站点根、必 404；`markdown.ts:safeMediaUrl` 会在有 `projectId` 时自动补成上面的绝对形态，但后端提示词仍要求模型直接用绝对 URL。
- **`list_assets` 负责拼 URL**：返回 `projectId`、`media[]`（含拼好的 `markdown` 片段）、`assets[].url`、`plan[].videoUrl`。模型复制 `media[].markdown` 即可，不需要自己拼。
- **前端按扩展名降级**：`![x](a.mp4)` → `<video controls>`，音频 → `<audio>`，其余 → `<img>`。所有媒体带 `data-media-src`，由 `ChatPane` 的点击代理打开 `MediaDialog` 大图/播放器。
- **表格里的图片可用**：`splitTableRow` 先把 `](...)` 内的 `|` 换成占位符，避免表格切碎图片语法。
- **后台渲染完成通知带附件卡片**：`renderWake.notifyRenderJobTerminal` 在 `done` 时给事件补 `attachments: [{ path, kind: "video" }]`，前端走 `BubbleAttachment`（缩略图/▶+文件名），不依赖模型是否记得贴图。
- **安全边界**：`safeUrl` 仍拒绝 `javascript:` 等伪协议与 `//host`；只放行 `http(s)`、`mailto`、`/`、`./`、`#` 和无协议相对路径。

模型侧说明在 `agent/prompt.ts` 的「展示素材给用户」一节；这条通道不新增工具，也不产生额外费用。

### 计费操作的确认卡片

远程 `generate_shot` / `generate_still` / `edit_image` 共用一张确认卡片，不依赖用户打字说“确认”。`generate_still` / `edit_image` 的本地 GPU 与参考帧回退免费，不额外拦截；`generate_shot` 为避免误提交，本地与远程都保留确认门槛。

```
Agent 调对应工具（confirmed:false）
  → tools.ts 返回 { ok:true, requiresConfirmation:true, title, confirmationArgs }
  → loop.ts:confirmationRequest() 追加 { type:"confirmation", action:<工具名>, args } 事件
  → 前端渲染「提交生成 / 取消」卡片
  → 点「提交」→ 前端发一条以 [确认卡片] 开头、含 action 与 arguments 的用户消息
  → Agent 按原参数调用对应工具并补 confirmed:true
```

- **`confirmed=false` 不是错误**：返回 `ok:true` + `requiresConfirmation`，远程出图/改图在返回前只解析后端，不发图片请求，视频也不会占用任务。
- **重复计费提示**：`generate_shot(force=true)` 会保留在确认参数中，卡片明确警告会丢弃旧任务并二次计费。
- **提交消息对前端隐藏**：`server.ts:historyMessages` 与 `useAgentChat.ts:sendMessage` 都按 `[确认卡片]` 前缀过滤，和 `[系统通知]` 同一口径；刷新后卡片不重建（用户只需重新要求提交）。
- **双击保护**：`confirmSubmitRef` 占位，只允许一个确认提交在飞。
- **点「取消」不唤醒模型**：只本地置灰卡片并提示未产生费用，避免无意义的 LLM 轮次。

## 数据模型

`Project`（`project.json`）是唯一状态源：

- `brief`：需求
- `learning`：学习状态、错误/警告、镜头数、源尺寸与 `annotationFailures` 待补标镜头 id
- `styleBible`：风格圣经（可内联，体积可控）
- `plan[]`：分镜、提示词、状态、成片路径、`videoId`
- `assets[]`：所有产物的相对路径索引

`SliceManifest`（`learning/slice.json`）保存每个镜头的时间、关键帧、采样、片段与标注。分镜只存 `referenceShotIds`，不复制片段。

`Skill`（`data/skills/<id>/skill.json`）是全局资产：规则、prompt fragment、作用面（`appliesTo`：video / still）、证据（项目/镜头/证据图）、反馈、置信度、状态、版本与修订历史。`SKILL.md` 由 JSON 生成，便于人和 Agent 阅读。

公开技能库 `skills/<id>/` 是另一层：只存 kind/name/summaryZh/instruction/promptFragment/applicableWhen/avoidWhen/tags/version 等**可分发知识**，无证据图（第三方版权）、无反馈与置信度。运行时 `searchSkills` / `readSkillResolved` 合并本机 `data/skills/` 与公开 `skills/`，同 id 时本机覆盖公开；公开条目 hydrate 成默认 `candidate / 0.32`，不写回、不记反馈。`export_skills` 负责把本机技能剥离私有字段后导出到 `skills/`。

## 工具目录

| 工具 | 作用 | 费用 |
| --- | --- | --- |
| `update_brief` | 记录需求 | 无 |
| `study_reference_video` | 切片 + 标注 + 归纳 + 存风格包 | VLM/LLM |
| `read_style_bible` | 按 section 读取风格圣经 | 无 |
| `read_learning_shots` | 读取逐镜明细 | 无 |
| `describe_image` | 视觉模型读项目内图片，返回构图分析 + 可用的 t2v 英文画面段 | 视觉模型调用（同图同 focus 命中缓存则免费） |
| `download_xhs_video` | 下载小红书笔记视频到项目 | 无 |
| `search_skills` / `read_skill` | 检索/读取全局技能 | 无 |
| `extract_skills` | 从当前项目补跑技能抽取 | 文本模型 |
| `record_skill_outcome` | 记录技能使用效果 | 无 |
| `update_skill` / `merge_skills` | 修正/合并技能 | 无 |
| `review_skill_duplicates` | 扫描近义重复并给出合并建议 | 无 |
| `export_skills` | 把本机技能导出为公开条目到 `skills/`（剥离证据图/反馈/置信度） | 无 |
| `update_style_bible` | 人工修正（深合并） | 无 |
| `plan_shots` | 写入分镜，可带 referenceImages/referenceVideos | 无 |
| `set_shot_references` | 把项目内图片/视频绑定到分镜（Ref2VA/I2VA/FL2VA） | 无 |
| `build_shot_prompt` | 生成并校验 H3 提示词 | 文本模型 |
| `generate_still` | 定妆照/场景照（本地 GPU / 远程接口 / 回退参考帧；远程需先确认卡片） | 本地与参考帧免费；远程按张计费 |
| `generate_shot` | H3 生成单镜（`confirmed=false` 只弹确认卡片，`true` 才提交；已有未完成任务时会拒绝，除非 `force=true`） | icompify 按次计费；本地网关免费 |
| `resume_shot` | 接回已提交但本地放弃等待的任务（`probeOnly` 只查状态） | 无（任务已计费） |
| `stitch_shots` | 统一转码后拼接分镜（硬切/叠化），输出成片 | 无（本地 ffmpeg） |
| `edit_image` | 局部改图并另存（远程需先确认卡片，本地直接执行） | 远程按张计费（本地 GPU 免费） |
| `list_assets` | 查看状态；返回可直接内联的 `media[].markdown` / `assets[].url` | 无 |
| `delete_assets` | 批量或按路径删除素材文件，同步清理分镜里的 video/firstFrame/referenceImages 引用（需 `confirmed=true`） | 无 |
| `list_style_packs` | 查看风格包 | 无 |
| `apply_style_pack` | 套用风格包并复制引用素材 | 无 |
| `set_stage` | 更新阶段 | 无 |
| `rename_project` | 重命名当前项目标题 | 无 |
| `delete_project` | 删除当前项目（需 `confirmed=true`） | 无 |

## 扩展点

- **换文本/视觉模型**：只改 `settings.json`。任何 OpenAI 兼容网关都能用；工具调用需要网关支持 `tools`。
- **换视频供应商**：`providers/video/index.ts` 按 `video.provider` 分流；新增后端实现同签名 `generateVideoJob` 并注册分支即可。
- **改图**：`editImageWithModel`（`providers/image.ts`）在远程后端打 `/v1/images/edits`（multipart，主备模型 + 502 退避重试口径与出图一致），本地后端把原图作为 `--ref` 条件图；结果由 `edit_image` 工具写进 `assets/edits/` 并登记 asset（`meta.editedFrom` 指向原图，不覆盖原图）。
- **换图片供应商**：`providers/image.ts` 有 icompify（SGLang chat 多模态 `/v1/chat/completions`，默认；`image.model` + `image.fallbackModel` 主备两个模型，`GenerateImageOptions.model` 可单次覆盖；改图用 `image.editModel`）、OpenAI `/images/generations`、OpenRouter `/images`、本地 GPU（`direct` 本机 spawn / `ssh` 远端调脚本）四类，通过 `image.api` 与 `image.local.mode` 切换；统一返回 `{ bytes, mimeType, model, backend }`。远程后端由 `remoteImageBackend` 从 `api` 或 `baseUrl` 推断，`remoteImageReady` 统一判定是否可用（icompify 无 Key 视为未配置）。
- **本机出图链路**：`localImageMode` 按 `image.local.mode` 选直连或 SSH；`resolveImageBackend` 决定本机/远端/回退。直连直接 `Bun.spawn` 脚本并读临时产物；SSH 则 `withRemoteWorkdir` 建远端目录 → `scpToRemote` 传条件图 → `sshRun` 执行脚本 → `fetchRemoteFile` 拉回 PNG → `finally` 删除远端目录。仍然「一张一进程」，不做任务排队；需要批量时在 GPU 侧自行批量。
- **本地视频链路**：`video.provider=local` 时 `providers/video/local.ts` 调自建网关（契约见 [docs/local-gpu.md](docs/local-gpu.md)）：`POST /v1/jobs` → 轮询 `GET /v1/jobs/{id}`（透传 progress/log）→ `GET /v1/jobs/{id}/file` 下载 mp4；取消时先 `DELETE` 再抛错。网关单 worker 串行，出图与出片不能并发；本地只支持 t2va/i2va/ref2va（ref2va 单张参考图），不支持尾帧与参考视频。
- **加镜头技能**（例如口型、音乐、转场）：新工具 + `agent/prompt.ts` 里的流程说明；重活放到 `src/generate/`。
- **接工作流画布**：`styleBible`、`slice.json`、`plan[]` 都是稳定 JSON，可直接映射到节点/连线。
- **换技能检索**：`store/skills.ts` 的 `searchSkills` 是唯一检索入口，可替换为 embedding/向量库而不影响工具层。
- **加下载源**：在 `providers/download/` 增加适配器，保持 `{path,title,duration,...}` 返回；学习工具按 URL 分流。

## 上限与后续

- 切片检测是启发式，不识别渐变转场；长片按等分退化。
- 标注默认 3 路有限并发（`learning.annotationConcurrency` 上限 8）；仍需按供应商 QPS 调整。进程内任务不能跨服务重启自动续上，但同源重试会复用已落盘结果。
- 已支持硬切/叠化拼接；字幕、复杂转场、混音与多轨编辑未做。
- `generate_shot` 已做 T2VA / Ref2VA 真实计费验证；首次使用仍建议 4 秒单镜。
- 风格包不做版本合并，套用是整体替换。
- 技能检索是词法匹配，不做语义向量；反馈不会自动改写规则，需要 Agent/人工 `update_skill`。
- 小红书下载依赖 yt-dlp 和浏览器登录态，私密/地区限制/风控笔记会失败。
