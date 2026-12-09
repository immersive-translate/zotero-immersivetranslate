startup-begin = 插件加载中
startup-finish = 插件已就绪
menuitem-translate = 使用沉浸式翻译(Ctrl/Cmd+Shift+B)
menuView-tasks = 查看沉浸式翻译任务(Ctrl/Cmd+Shift+H)
pref-shortcut-duplicate-error = 该快捷键已被另一个插件动作使用。插件快捷键不能重复。
pref-shortcut-native-conflict-error = Shift+字母 是 Zotero 条目列表原生跳转功能，不能作为插件快捷键。
pref-shortcut-conflict-guidance = 自定义快捷键可能与 Zotero 或系统快捷键冲突。插件不会因此阻止保存，但 Zotero 或系统可能会优先处理。

prefs-title = 沉浸式翻译
item-filed-status = 翻译状态

translateMode-all = 双语模式 & 译文模式
translateMode-dua = 双语模式
translateMode-translation = 仅译文

translateModel-qwen = Qwen
translateModel-kimi-qwen = Kimi + Qwen(限时测试)
translateModel-kimi-deepseek = Kimi + DeepSeek(限时测试)
translateModel-deepseek = DeepSeek
translateModel-doubao = 豆包
translateModel-glm-4-plus = GLM 4.7
translateModel-OpenAI = OpenAI
translateModel-Gemini = Gemini
translateModel-glm-4-flash = 智谱 4 Flash

auto = 自动
ocr_workaround_enable = 开启
ocr_workaround_disable = 关闭

font_family_serif = 宋体
font_family_sans-serif = 黑体
font_family_script = 楷体

dual_mode_lort = 左右对照：原文｜译文
dual_mode_ltro = 左右对照：译文｜原文
dual_mode_uodt = 页面交替：原文在前
dual_mode_utdo = 页面交替：译文在前

layoutModel-version-2 = 版本 2
layoutModel-version-3 = 版本 3

confirm-title = 翻译确认
confirm-options = 选项
confirm-article-single = 当前选择的文章
confirm-article-multiple = 已选择 { $count } 个条目。下方显示第一项。
confirm-article-unknown = 未命名文章
confirm-article-metadata-unknown = 作者/年份不可用
confirm-enable-compatibility = 是否启用兼容模式
confirm-enable-compatibility-description = 启用后将会改善 PDF 兼容性，但是会增大输出文件大小
confirm-enable-ocr-workaround = 是否启用 OCR 临时解决方案
confirm-enable-ocr-workaround-description = 当您的扫描/图片版 PDF 文件已进行 OCR 处理，且为白底黑字时，可以尝试启用 OCR 版的临时解决方案。该方案将在译文下方添加白色矩形块，以覆盖原文内容。
confirm-translate-model = 翻译模型
confirm-translate-mode = 翻译模式
confirm-target-language = 目标语言
confirm-yes = 确认
confirm-cancel = 取消

task-no-pdf = 没有找到可以翻译的 PDF

column-item = 条目
column-attachment = 附件
column-target-language = 目标语言
column-translate-model = 翻译模型
column-translate-mode = 翻译模式
column-pdfId =  任务 ID
column-status = 任务状态
column-stage = 当前阶段
column-progress = 翻译进度
column-error = 错误信息

task-uncomplete = 任务未完成
task-select-tip = 请选择一个任务
task-copy-success = 复制任务 ID 成功！
task-cancel-success = 取消任务成功
task-cancel-tip = 只能取消未开始的任务

task-status-queued = 未开始
task-status-uploading = 上传中
task-status-translating = 翻译中
task-status-success = 成功
task-status-failed = 失败
task-status-canceled = 已取消

task-stage-queued = 排队中
task-stage-uploading = 正在上传 PDF
task-stage-parse-pdf = 正在解析 PDF
task-stage-DetectScannedFile= 正在检测是否为扫描版
task-stage-ParseLayout= 正在解析页面布局
task-stage-ParseParagraphs= 正在解析段落
task-stage-ParseFormulasAndStyles = 正在解析公式&样式
task-stage-RemoveCharDescent = 正在修正字符偏移量
task-stage-TranslateParagraphs = 正在翻译段落
task-stage-Typesetting = 正在排版
task-stage-AddFonts = 正在添加字体
task-stage-GenerateDrawingInstructions = 正在导出 PDF 页面
task-stage-SubsetFont = 正在子集化字体
task-stage-SavePDF = 正在生成 PDF 文件
task-stage-prepareFileDownload = 正在处理文件
task-stage-ParseTable = 正在解析表格
task-stage-WaitingInLine = 正在排队
task-stage-CreateTask = 正在创建任务
task-stage-downloading = 下载中
task-stage-completed = 翻译完成
task-stage-preparing = 准备上传
task-stage-submitting = 正在提交任务
task-stage-submitted = 已提交，等待处理
task-stage-awaitingDelivery = 等待下载译文
task-stage-paused = 已暂停
task-stage-submissionUnknown = 提交结果待确认
task-detail-empty = 选中任意任务可查看完整信息与错误说明；双击任务行可复制任务 ID。

# Network and download related strings
network-slow-title = 当前网络访问较慢
network-slow-message = 下载耗时较长，当前任务仍保留原 ID。请勿通过重新提交翻译来重试下载。
network-slow-dont-remind = 不再提醒
oidc-clear-confirm = 清空只隐藏列表并暂停尚未派发的任务。已开始任务仍可能提交、计费、下载或添加附件；不会取消远端或退款。继续？
oidc-delivery-confirm = 上次添加结果附件的结果不明，重新获取可能重复添加附件。只取原结果，不重新创建翻译。继续？
oidc-new-confirm = 重新发起是一个新任务。原服务端可能已接受旧任务，可能重复翻译、再次计费。继续选择本次翻译选项？
oidc-legacy-select = 选择本次接回的旧条目编号（逗号分隔）。仅接已有任务 ID，不重新提交翻译。
oidc-legacy-confirm = 可能再次添加旧任务的结果附件；只获取原结果，不重新提交翻译。确认接回本批？
oidc-legacy-summary = 旧任务接回结果
oidc-legacy-item-unidentified = 条目详情不可用
oidc-legacy-adopted = { $source }：已接回
oidc-legacy-already-adopted = { $source }：已接回或已结束
oidc-legacy-failed =
    { $code ->
        [state_retry_required] { $source }：无法确认是否已保存到本地。请恢复存储访问后点击「重试」重新加载任务列表。如果列表里没有这条旧任务，再通过「接回选中的旧任务」选中它。没有提交新的翻译。
       *[other] { $source }：失败（{ $code }）
    }
oidc-legacy-not-attempted = { $source }：未尝试（{ $code }）
oidc-legacy-no-pdf-id = 没有原任务 ID
oidc-task-delivered-pending = 附件已添加，本地记录尚未完成
oidc-tag-failed = 附件已导入，但标签保存失败。
oidc-open-failed = 附件已导入，但阅读器打开失败。
oidc-temporary-cleanup-failed = 本次下载的临时副本未能删除。
oidc-error = 操作已暂停（错误码：{ $code }）。请先查看原任务，再决定如何重试。
oidc-business-rejected = 翻译请求被服务端拒绝或任务执行失败。请在任务管理器查看原任务状态，或检查账号额度与 PDF 文件后重试。
oidc-translation-failed = PDF 翻译未能完成，服务端已中止该任务。请先在任务管理器确认原任务状态后再决定是否重新提交。
oidc-business-response-unknown = 网络异常或未收到服务端明确结果，已暂停自动重试。请先在任务管理器核对原任务，避免重复提交。
oidc-business-response-invalid = 翻译服务返回了无法识别的数据，操作已暂停。请先查看原任务状态，稍后再试。
oidc-file-transfer-failed = PDF 文件上传或译文下载失败，请检查网络连接后在任务管理器中重试原任务。
oidc-file-empty = 下载到的译文文件为空，已暂停导入。请稍后在任务管理器中重新获取原结果。
oidc-attachment-missing = 找不到对应的 PDF 附件（可能已被移动或删除），无法继续翻译。
oidc-guard-invalid-token = 登录状态已失效且未能自动刷新，请在插件设置中退出后重新登录。
oidc-task-in-progress = 该任务正在处理中，请稍候，无需重复操作。
oidc-task-unavailable = 该任务已结束或当前不可操作，请在任务管理器刷新查看最新状态。
oidc-task-already-delivered = 该任务的译文附件已导入完成，无需重复获取。
oidc-manual-new-task-required = 该任务尚未生成远端任务编号，如需翻译请手动发起新任务。
oidc-login-required = 请先在插件设置中登录。本次事件未加入待执行队列。
oidc-submission-unknown = 提交结果不明，不会自动重新提交。手动新任务可能再次计费。
oidc-delivery-unknown = 添加附件的结果不明。重取原结果前，需要确认可能重复添加附件。
oidc-storage-error = 本地状态未能确认提交。请腾出空间或恢复访问权限后重试，不要删除状态库。
oidc-file-configuration = 文件地址不是允许的 HTTPS 地址。原任务 ID 已保留；请先修正地址来源，再获取原结果。
oidc-session-SigningIn = 等待浏览器登录
oidc-session-CommittingSignIn = 正在完成登录（不可取消）…
oidc-restart-required = 安装完成后需要重启 Zotero 生效。可点击「立即重启 Zotero」，或稍后手动退出再重新打开；重启后若插件管理器中已安装并启用，无需重复安装。
oidc-restart-now = 立即重启 Zotero
oidc-restart-later = 稍后手动重启
oidc-install-updated = 已成功更新至 v{ $version }，无需重启，可直接使用。
oidc-temporary-install-unverified = Zotero 无法确认临时安装前运行的是哪个版本。请在隔离的开发资料中通过 pnpm start 启动，或安装普通 XPI 文件。临时安装不会保留到下一次启动。
oidc-session-Restoring = 正在检查已保存的登录…
oidc-session-Ready = 已登录
oidc-session-Disposed = 已停止
oidc-account-restoring-tasks = 已登录，正在恢复翻译任务…
oidc-account-cancelling = 正在取消登录…
oidc-account-signing-out = 正在退出登录…
oidc-account-error = 未能完成账号操作，请重试。
oidc-account-sign-out-title = 退出 Zotero 插件账号？
oidc-account-sign-out-message = 退出插件不会退出网站。如需换号，请先在国际站（immersivetranslate.com）切换账号，再回到插件重新登录。
oidc-account-sign-out-confirm = 退出登录
oidc-logout-not-persisted = 退出状态未完整保存。本进程已暂停，但重启可能再次尝试旧凭据。请恢复存储访问后重试退出。
oidc-logout-residual = 已清除自动恢复指针，但凭据删除失败。下次不会自动恢复此登录，存储中仍可能留有凭据。
oidc-logout-revocation = 本地已退出，远端撤销尚未确认；网站浏览器会话不会因此退出。
oidc-forbidden = 当前账号或应用授权不允许访问，未刷新，也未退回 Key。
oidc-unavailable = 认证依赖或配置不可用，反复刷新凭据无法解决。
oidc-engine-unavailable = 本地引擎未能启动，翻译已暂停。请先处理提示中的配置或存储错误。
oidc-abandon-confirm = 确认放弃选中的本地任务？本插件将停止跟进并移除本地任务记录，不会取消远端翻译或退款；结果不明的远端任务仍可能完成或计费。旧来源会保留去重事实，不能再次接回同一条目。
oidc-abandon-list-recovery-title = 已放弃本地任务
oidc-abandon-list-recovery-message = 所选任务已移除，但未能加载剩余任务。请恢复存储访问后点击「重试」重新加载列表，无需再次放弃该任务。
