# dsh-settings-resize

在 DeepSeek Harness 的**设置 → 通用设置**里加四个滑动条，用来调节设置弹窗的宽度、高度、透明度，以及右侧栏宽度。拖动即刻生效，选择会被记住。

界面文案中英双语，跟随 DSH 的语言设置自动切换。

中文 | [English](README.en.md)

> Adds four sliders to **Settings → General** that resize the DeepSeek Harness Settings dialog, adjust its transparency, and set the right panel width. Changes apply immediately and persist across restarts. The UI follows the active DSH language (Chinese or English).

## 功能

- **宽度 / 高度 / 透明度 / 右侧栏宽度四个滑动条**：宽度 640–2400 px，高度 480–2160 px，透明度 0–100%，右侧栏 300–1200 px。
- **右侧栏宽度重启后恢复**：DSH 自己会记住每个对话打开了哪些标签页，但不记面板宽度 —— 它存在每次加载都会重置的根布局里。插件在启动时把保存的宽度重新应用一次，正好补上这一项。
- **即时生效**：拖动时正在打开的设置弹窗马上跟着变化，不需要保存或重启。
- **持久化**：写入 `localStorage` 的 `dsh.settingsResize.v1`，完全退出 DSH 再打开仍然是上次的设置。
- **中英双语**：文案来自插件内置的 zh / en 字典，在「设置 → 通用 → 语言」里切换即时生效。
- **恢复默认**：一键回到 DSH 原始的 800 × 800、完全不透明，并停止干预右侧栏宽度。
- **启动时窗口**（设置 → 通用设置里三选一）：
  - **恢复上次的位置和大小**（默认）：位置、尺寸和是否最大化都原样恢复。
  - **默认最大化**：最大化到上次所在的显示器 —— 主屏退出就主屏最大化，副屏退出就副屏最大化。
  - **保持原生默认**：不干预窗口，使用 DSH 自己的默认位置和大小。
- **前两项都会记住副屏**：位置按工作区坐标记录，跨显示器不会错位。
- 窗口操作由一个原生小程序（`tools/window-keeper.exe`，由 `tools/window-keeper.c` 编译）完成；它除了启动时恢复一次之外只读取窗口、不改变窗口，所以你之后手动缩放或移动都不会被打扰。位置靠系统窗口事件通知，只有真正移动或缩放时才读取一次，静止时完全不碰窗口。常驻内存约 5 MB。
- **自带兜底**：如果这个 exe 被杀毒软件删除或阻止运行，插件会自动改用同目录下的 PowerShell 版（`tools/window-keeper.ps1`）继续工作，功能不变、只是内存占用升到约 116 MB。切换记录写在 `%LOCALAPPDATA%\dsh-window-keeper\host.log`，该文件上限 64 KB，超出后自动轮转为 `host.log.old`，不会无限增长。

> 说明：DSH 的窗口属于 Electron 主进程，而插件运行在另一个进程（DSH Host），两者之间没有窗口几何的 IPC 通道，所以插件自身无法读取或设置窗口位置；这也是为什么用外部脚本。
- **不会溢出屏幕**：宽度不超过 `100vw - 48px`，高度不超过 `100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px))`，窗口缩小时弹窗被自动夹住。
- **只作用于设置弹窗**：规则全部挂在 `[data-shortcut-modal="settings"]` 上，其他弹窗、面板和页面不受影响。
- **模型开关**：在 **设置 → 模型** 里每个提供商的卡片内，模型列表下方有开关。关闭后该模型**不再出现在对话时的模型选择器**里，但**设置页仍然显示它**（带「已隐藏」标记），随时可以重新打开。某个提供商的模型全部关闭时，该提供商也不会出现在选择器里。
- **选择模型后自动启用团队协作**：在 **设置 → 模型** 页面底部的开关。打开后，每次在对话里选择模型都会自动把模型菜单里的「启用智能体团队协作」打开；关闭则不再自动打开。只在根会话生效（子会话继承根的状态，DSH 也不允许子会话单独切换）。
- **DSH 0.3.0 起建议同时开启内置默认值**：在 profile 的 `cordis.patch.yml` 里给 `agent-team` 加 `config: { defaultEnabled: true }`。它让**新会话**在第一次模型步骤前就启用团队协作，与本插件的「选模型后自动开启」互补：前者覆盖会话创建，后者覆盖会话中途的模型切换。
- **可干净停用**：`<style>` 标签、四个 CSS 变量、槽位注册和语言字典都登记在 `ctx.effect` 的清理函数里，禁用或卸载插件后设置弹窗回到原始状态，模型过滤器也会被撤掉。

## 模型开关怎么实现的

关键在于**两个界面读的是不同数据源**：

| 界面 | 数据来源 |
|---|---|
| 设置 → 模型 | 设置文档里的 `models` / `providers.<id>.models` |
| 对话时的模型选择器、`/model` 弹窗 | `buildModelCatalog()` → `ctx.llm.listModels()` |

所以插件**不改设置文档**，而是在 Host 侧包装 `listModels`，把关闭的模型从返回值里剔除。设置页因此完全不受影响，模型照常列出、照常编辑。

包装装在活的 LLM 注册表上，由 disposer 撤销，因此禁用插件不会留下任何持久化痕迹。开关清单存在插件自己的设置命名空间里，供界面读取。

## 结构

| 文件 | 作用 |
|---|---|
| `package.json` | 包清单：`dsh.bundle.patch` 指向 bundle patch，`dsh.client` 声明 Web 客户端半 |
| `cordis.patch.yml` | 只插入一行 `dsh-settings-resize` |
| `lib/index.js` | 宿主半，空实现；它的存在让客户端半随引导图一起加载 |
| `client/client.js` | 全部功能：样式表、CSS 变量、`settings.general.item` 槽位注册、四个滑动条组件 |
| `locale/{en,zh}.json` | 插件页显示的标题与说明 |
| `icon.svg` | 插件图标 |
| `test/lifecycle.cjs` | 生命周期仿真测试（`node test/lifecycle.cjs`） |

## 透明度的实现取舍

透明度**只作用于弹窗底衬**，用 `color-mix` 把底色 token 向 `transparent` 稀释；文字与控件保持不透明，所以调透后内容依然可读：

```css
background: color-mix(
  in srgb,
  var(--dsw-alias-bg-layer-2) var(--dsh-settings-alpha, 100%),
  transparent
) !important;
```

滑块度量的是「透明度」，CSS 变量保存的是「不透明度」的补值（`100% - 透明度`）。

上限 100% 意味着底衬可以完全透明。为了让弹窗在那种状态下仍然可定位，面板边缘叠了一圈随透明度增强的描边（`--dsh-settings-edge`），拖满时达到最强：

```css
outline: .5px solid
  color-mix(in srgb, var(--dsw-alias-border-l2) var(--dsh-settings-edge, 0%), transparent) !important;
outline-offset: -1px !important;
```

用 `outline` 而不是 `border`，是因为描边不占布局，弹窗尺寸与你设定的宽高严格一致。

`localStorage` 记录形如：

```json
{"width":1200,"height":900,"heightUnit":"px","transparency":20}
```

## 实现要点

设置弹窗的 class 由 CSS Modules 生成（当前是 `wCInkW_panel`），哈希随版本变化，所以这里只使用稳定属性 `data-shortcut-modal="settings"` 作为选择器。

尺寸走两个自定义属性，透明度走第三、第四个：

```css
html {
  --dsh-settings-w: 800px;
  --dsh-settings-h: 800px;
  --dsh-settings-alpha: 100%;  /* 底衬不透明度 = 100% - 透明度 */
  --dsh-settings-edge: 0%;     /* 边缘描边强度 = 透明度 */
}
[data-shortcut-modal="settings"] {
  width: var(--dsh-settings-w) !important;
  height: var(--dsh-settings-h) !important;
  max-width: calc(100vw - 48px) !important;
  max-height: calc(100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px))) !important;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) var(--dsh-settings-alpha), transparent) !important;
  outline: .5px solid color-mix(in srgb, var(--dsw-alias-border-l2) var(--dsh-settings-edge), transparent) !important;
  outline-offset: -1px !important;
}
```

`!important` 是必需的：原规则来自同优先级的 CSS Modules 选择器。变量写在 `document.documentElement` 的行内样式上，清理时逐个 `removeProperty`。

## 安装

从 GitHub 直接安装（推荐）：

```sh
dsh plugin add https://github.com/hansomgar/dsh-settings-resize
```

也可以在 DSH 的 **设置 → 插件** 页里填入上面的仓库地址安装。

本地开发时，从工作目录安装：

```powershell
pnpm add "file:E:\Data\data_dsh\2026\dsh-settings-resize"
```

或者把本目录登记进 profile 的 `dependencies` 与 `dsh.profile.bundles`，然后 `npm install`。

## 停用

在插件页关闭 `dsh-settings-resize`，或在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- id: dsh-settings-resize
  disabled: true
```

设置弹窗即回到 DSH 原始尺寸，`localStorage` 中的记录保留，重新启用后继续使用。
