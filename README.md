# Zotero Immersive Translate plugin

[![zotero target version](https://img.shields.io/badge/Zotero-7-green?style=flat-square&logo=zotero&logoColor=CC2936)](https://www.zotero.org)
[![Using Zotero Plugin Template](https://img.shields.io/badge/Using-Zotero%20Plugin%20Template-blue?style=flat-square&logo=github)](https://github.com/windingwind/zotero-plugin-template)

这是沉浸式翻译的 Zotero 插件，使用 [BabelDOC](https://github.com/funstory-ai/BabelDOC) 翻译 Zotero 的 PDF 文献。

> [!NOTE]
> 本插件支持 Zotero 7–10（不兼容 Zotero 6），请升级至受支持的最新版本。

[在网页中使用 BabelDOC](https://app.immersivetranslate.com/babel-doc/)

## 预览

![Preview](./screenshots/preview.png)

## 下载

[在 Releases 页面下载](https://github.com/immersive-translate/zotero-immersivetranslate/releases)

## 使用

1. 从 [Releases](https://github.com/immersive-translate/zotero-immersivetranslate/releases) 下载 `.xpi`，在 Zotero 的「工具 → 插件」中选择「从文件安装插件」。更新时直接安装新版，不必先移除旧版。
   如果你用的是 **0.0.24 或更早版本**，请先等任务管理器里的翻译完成、结果附件出现在资料库，再覆盖安装。重启能停止旧插件，不能替它完成尚未交付的下载。

![Install](https://s.immersivetranslate.com/assets/r2-uploads/zotero_plugin_immersive_translate_babeldoc_20250507-daw1aSQgtbU9D3NZ.gif)

2. 如果提示重启，请完整退出 Zotero，再打开一次。在插件管理器中确认新版已安装并启用，**已安装就不必重装**。首次安装、彻底卸载后再装，或无法确认旧版本已安全停止时需要重启；能确认旧任务已全部停止的直接覆盖安装可立即使用。打开 **设置 → 沉浸式翻译 → 账号**。
   如果已经点了「移除」，先关闭插件管理器完成移除，再重新打开并安装。Zotero 10.0.9 在「撤销」仍显示时重装，随后关闭管理器仍可能移除插件。

3. 点击「登录沉浸式翻译」，在浏览器完成登录，按网站提示确认授权。回执页表示授权已送回插件，最终结果以 Zotero 账号区的「已登录」为准。账号区显示网站提供的昵称、头像和脱敏邮箱，并独立查询会员信息。Pro / Max 会员会显示对应徽标；仅当服务器返回有效期时才显示日期。重新打开 Zotero 会尝试恢复登录，不再要求确认。新版暂不支持 CN 来源和 CN 账号，登录失败不会退回 Key；旧版插件与原 Key 不受影响。
   在网站升级或续费后，切回插件账号页即可查看最新资料，不必退出再登录。页面后台更新资料。如果停留在页面时到了会员到期时间，插件会再查询一次。会员查询失败时显示「暂不可用」，只有服务器确认后才显示非会员。
   如果只通过设置搜索查看账号卡，搜索不会重新查询会员。插件登录失效时，卡片会清除旧账号资料并显示登录入口，无需重新搜索。

退出插件账号不会退出网站。换号请先在国际站使用原有账号切换／退出，再重新登录插件。

4. 在设置页面配置目标语言、翻译模型、翻译模式等等。

5. 在 Zotero 的文献管理页面，右键文件，出现右键菜单，选择 `使用沉浸式翻译`

![Translate](./screenshots/right_menu.png)

6. 在弹出的窗口中二次确认，之后会出现任务管理窗口，显示翻译任务的进度。

![Task Manager](./screenshots/task-modal.png)

## 翻译任务管理

在任务管理窗口，可以查看翻译任务的进度及结果。

![Task Manager](./screenshots/task-modal.png)

选中某一项任务，点击窗口底部的按钮，进行对应操作。

### 取消

目前仅支持取消未开始的任务。

### 复制任务 ID

当翻译任务开始后，会产生一个任务 ID，可以点击 `复制任务 ID` 按钮，复制任务 ID。

当翻译失败，或出现错误，可以复制任务 ID，进行反馈。

### 查看翻译结果

当翻译任务完成后，可以点击 `查看翻译结果` 按钮，直接用阅读器打开翻译后的 PDF。

## 翻译任务的恢复

新任务保存了服务端任务 ID 后，同账号重新登录可继续查询原进度、下载尚未交付的结果，不重新创建翻译。自动翻译开关只影响后续新增附件，不取消已开始任务或合法的已知 ID 恢复。

如果插件已收到任务 ID，却提示本地保存失败，先不要退出账号或重启 Zotero。恢复磁盘空间或写入权限后，在任务管理器点击「重试」，继续取回原任务，不要重新发起翻译。尚未保存的 ID 只在当前会话中可找回。

要接回旧版任务，请打开 **查看 → 查看沉浸式翻译任务**，点击“接回选中的旧任务”，选择本批条目并确认可能再次添加旧结果附件。只接已有、当前账号可访问的任务 ID；没有 ID 的旧待办留在原处，不自动上传。手动重新发起是新任务，可能重复翻译、再次计费。

如果创建请求的结果不明，插件会暂停，不自动重新提交。如果添加结果附件的结果不明，重新获取前会提示可能重复附件；只有确认后才取原结果，不重建翻译。双语版与纯译文分别记录交付状态。

清空列表不取消已经开始的翻译，也不退款。在途任务仍可能提交、下载或添加附件；未派发项会暂停。提交或导入结果不明的任务不能被清空隐藏。存储出错时先腾出空间或恢复权限，再重试原任务；不要删除状态库。

如果提示「附件已添加，本地记录尚未完成」，不必重新翻译。恢复存储后重试原任务；显示成功后即可清空列表，资料库里的 PDF 会保留。

选择“放弃本地任务”并确认后，会停止跟进该本地条目，不会取消远端翻译或退款，未知的远端任务仍可能完成或计费。任务有在途处理时不能放弃，须待该次处理结束；旧来源只压缩详情并保留去重记录，不能重复接回同一条目。取消确认或持久化失败时不宣称已放弃。

新版结果传输仅接受 HTTPS 且不跟随重定向。文件地址不符合要求时任务暂停、保留原 ID；地址来源修正后只恢复原结果，不重新收费。

**不要随意降级同一资料目录的插件。** 旧版可能自动重传旧的无 ID 待办，或再次处理旧 ID。只有旧 writer 已停止、旧集合没有可自动执行条目且新状态目录不受旧版写入影响时，才可降级；否则应暂停新版插件，保留原 Key 服务。

刷新凭据只保存在 Zotero 的凭据存储中，短期访问凭据只留在内存。宿主接受保存不等于立即落盘；崩溃或轮换结果不明时，可能需要重新登录。退出状态未能持久保存时，插件会明确提示重启仍可能尝试旧凭据，不承诺无损恢复或物理擦除。

## 快捷键

- `Ctrl+Shift+B`（macOS 为 `Cmd+Shift+B`）翻译选中的文献
- `Ctrl+Shift+H`（macOS 为 `Cmd+Shift+H`）打开任务管理窗口
- 可在插件设置页修改、清空或恢复默认快捷键；清空某一项只会停用对应动作。

## FAQ

### 为什么登录成功后仍不能翻译？

登录不代表具有翻译权益。翻译仍受原会员、额度和文件归属规则限制。凭据失效时请重新登录；依赖或本地存储故障不会通过换 Key 绕过。

### 如果翻译失败了，怎么办？

可以复制任务 ID，进行反馈。

### 如果翻译结果不满意，怎么办？

可以复制任务 ID，进行反馈。

## 不小心关闭了任务管理窗口，怎么办？

可以在 Zotero 的 `查看` 菜单下，点击 `查看沉浸式翻译任务`，打开任务管理窗口。

## 反馈

如果是插件功能问题，可以在 [Issues](https://github.com/immersive-translate/zotero-immersivetranslate/issues) 中反馈。

如果是翻译结果问题，可以 [加入 BabelDOC 的内测群](https://immersivetranslate.com/zh-Hans/docs/communities/)，发生任务 ID 进行反馈。

## 贡献

构建插件时，OIDC 注册配置的 `audience` 数组需包含 `imt:api`，且 `scope` 为 `openid offline_access account:read pdf-translate:submit pdf-translate:read`。完整配置见 [贡献指南](CONTRIBUTING.md)。
