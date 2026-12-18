<p align="center">
  <img src="app/src-tauri/icons/icon.png" alt="Redis Cat" width="160" />
</p>

<h1 align="center">Redis Cat · Redis 桌面客户端</h1>

<p align="center">一款原生、快速、简洁的 Redis 可视化工作台，支持 Windows / macOS / Linux。</p>

Redis Cat 使用 Rust 负责全部 Redis I/O 与安全边界，Tauri 2 承载桌面壳层，React + TypeScript 驱动界面。无论是日常键值排查、大数据量迁移，还是 RDB 离线分析与实例监控，都可以在一个轻量的桌面应用内完成。

## 使用手册

完整的使用说明、功能教程与常见问题请查阅在线使用手册：

- 使用手册：<a href="https://rediscat.rcgzs.top/guide/overview.html" target="_blank" rel="noopener noreferrer">rediscat.rcgzs.top/guide/overview.html</a>

## 界面预览

### 运行状态

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/status.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/status.png" alt="运行状态" />
</a>

### 键空间与值编辑

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/keyspace.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/keyspace.png" alt="键空间与值编辑" />
</a>

### 命令行终端

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/terminal.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/terminal.png" alt="命令行终端" />
</a>

### 设置中心

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/settings.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/settings.png" alt="设置中心" />
</a>

## 功能特性

### 连接管理

- 支持单机、Sentinel、Cluster 模式，以及 SSH 隧道与 TLS 加密连接。
- 连接配置本地保存，密码默认不落盘；开启“记住密码”后以 AEAD 密文存入本地 SQLite。

### 键空间浏览与值编辑

- 基于 `SCAN` 的键空间索引与虚拟滚动，避免对大实例执行 `KEYS *`。
- 支持按前缀、类型、TTL 等条件过滤与树形/列表展示，支持收藏夹与常用命令片段。
- 支持 String、Hash、List、Set、ZSet、Stream、JSON、Geo 等数据类型的查看与编辑。
- 支持值的历史版本、差异对比与一键回滚。
- 提供文本 / Hex / Base64 / JSON 等多种解码视图与自定义解码器。
- 大值分块加载与 Monaco 编辑器，保证大键值场景下的界面流畅度。

### 命令与诊断

- 内置终端（支持 RESP2 / RESP3、命令补全与命令参考）和命令片段库。
- 实时监控：实例状态、指标图表、慢查询日志、Monitor、Pub/Sub、客户端列表与内存分析。
- 支持 Sentinel、Cluster 节点状态查看与集群运维操作。
- 支持 ACL 管理与配置对比，快速定位不同实例间的配置差异。

### 数据迁移与备份

- 支持跨实例的高速键迁移与批量操作（批量删除、重命名、过期时间设置等）。
- 支持键与数据库的批量导入 / 导出，覆盖多种常见格式（含 CSV、JSON、Excel 等）。
- 内置 RDB 离线解析、树形浏览、类型统计与 RDB 恢复能力。

### 安全与体验

- 只读模式在 Rust 命令执行层强制生效，危险命令需要二次确认。
- 支持值脱敏规则、字段级敏感信息隐藏。
- 提供浅色 / 深色主题与简体中文 / English 双语界面。
- 支持快捷键与编辑器偏好设置、任务坞与窗口状态记忆。
- 基础版与专业版许可：支持离线许可校验与激活。

## 安装

请前往官网下载对应平台的安装包：

- 官网：<a href="https://rediscat.rcgzs.top/" target="_blank" rel="noopener noreferrer">rediscat.rcgzs.top</a>
- 使用手册：<a href="https://rediscat.rcgzs.top/guide/" target="_blank" rel="noopener noreferrer">rediscat.rcgzs.top/guide</a>

当前支持的平台：

| 平台 | 说明 |
|---|---|
| Windows | x64 安装包 |
| macOS | Apple Silicon / Intel |
| Linux | `.deb` / AppImage 等 Tauri 产物 |

> 也可以从源码自行构建，详见下方“构建指南”。

## 构建指南

### 环境要求

- Rust stable（由 `rust-toolchain.toml` 固定版本与组件，要求 Rust 1.89+）
- Node.js 20.14+ 与 npm 10+
- 本地 Redis 6.2+（冒烟验证可选，推荐 7.x）
- Tauri 2 所需系统依赖：
  - macOS：Xcode Command Line Tools
  - Windows：WebView2 Runtime、MSVC 构建工具
  - Linux：`libwebkit2gtk-4.1-dev`、`build-essential`、`curl`、`wget`、`file`、`libssl-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`

### 获取源码

```bash
git clone <your-repo-url> redis-cat
cd redis-cat
```

### 安装依赖

```bash
# 安装前端依赖（网络受限时可加 --registry=https://registry.npmmirror.com）
cd app && npm install && cd ..
```

### 开发调试

```bash
# 启动桌面应用（自动拉起 Vite dev server；缺少 node_modules 时会自动安装）
./scripts/dev.sh

# 或者手动进入 app 目录运行
cd app && npm run tauri dev
```

### 构建安装包

```bash
# 构建当前平台的桌面安装包（Tauri bundle）
./scripts/build.sh

# 或者手动进入 app 目录运行
cd app && npm run tauri build
```

### 测试与验证

```bash
# 一次性执行格式检查、clippy、Rust 测试、前端构建与前端测试
./scripts/verify.sh

# 单独执行各项检查
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cd app && npm run build && npm test
```

### 本地辅助脚本

```bash
# 启动一个临时本地 Redis（无持久化）用于冒烟测试
./scripts/dev-redis.sh

# 无 UI CLI 冒烟
cargo run -p rediscat-cli -- redis://127.0.0.1:6379/0
```

## 项目结构

```text
.
├─ Cargo.toml                 # Rust workspace：crates/* + app/src-tauri
├─ rust-toolchain.toml        # Rust 工具链固定配置
├─ rustfmt.toml               # 代码格式化配置
├─ .github/workflows/ci.yml   # CI：检查、测试与多平台打包
├─ assets/                    # 项目视觉资源
├─ scripts/                   # 开发、构建、验证与本地 Redis 脚本
├─ crates/
│  ├─ rediscat-sdk/           # DTO、错误码、能力矩阵（无 tauri / redis 依赖）
│  ├─ rediscat-license/       # 基础版 / 专业版离线许可校验
│  ├─ redis-core/             # 连接、会话、命令执行、INFO 解析
│  ├─ redis-index/            # SCAN 索引、过滤、树构建
│  ├─ redis-codec/            # 文本 / Hex / Base64 / JSON 等编解码链
│  ├─ redis-ssh/              # SSH 隧道
│  ├─ redis-rdb/              # RDB 离线解析与恢复
│  └─ rediscat-cli/           # 无 UI 冒烟工具
└─ app/
   ├─ src/                    # React + TypeScript 前端
   │  ├─ components/          # 业务界面组件
   │  ├─ config/              # 应用与设置中心配置
   │  ├─ i18n/                # 中英文文案
   │  ├─ store/               # Zustand 状态
   │  └─ theme/               # 主题与样式
   └─ src-tauri/              # Tauri 适配层、SQLite 存储、IPC 与权限配置
```

## 技术栈

| 层 | 选型 |
|---|---|
| 桌面壳 | Tauri 2 |
| 后端 | Rust stable / edition 2024（MSRV 1.89） |
| Redis 协议 | `redis` 1.7（tokio、connection-manager、cluster、sentinel、tls） |
| 前端 | React 18 + TypeScript 5.9 + Vite 6 + antd 5 |
| 状态与国际化 | Zustand、i18next |
| 本地存储 | SQLite（rusqlite bundled，WAL） |
| 密码加密 | `ring` ChaCha20-Poly1305 + 本机密钥文件 |
| SSH / TLS | `russh`、`rustls`（统一使用 `ring` 加密后端） |

## 设计约束

1. **不执行 `KEYS *`**：索引一律走 `SCAN`，分批上报进度且可取消。
2. **索引只存键名**：类型、TTL、内存按可见页批量获取，避免百万键时内存失控。
3. **密码密文入库**：SQLite 中仅保存 AEAD 密文，密钥保存在本机应用数据目录；未勾选“记住密码”则不落盘。导出配置默认剔除密钥。
4. **只读模式在 Rust 层强制**：前端开关只是意图，拦截发生在命令执行层。
5. **大值分块过 IPC**：避免单次序列化拖垮界面。
6. **错误统一为 `IpcError`**：`code` 驱动国际化文案，`detail` 只放脱敏后的技术细节。

## 网络受限环境

若无法直连 crates.io，可使用 rsproxy 镜像预取依赖：

```bash
cargo --config 'source.crates-io.replace-with="rsproxy"' \
      --config 'source.rsproxy.registry="sparse+https://rsproxy.cn/index/"' fetch
```

依赖落盘后，后续构建可设置 `CARGO_NET_OFFLINE=true`。npm 可使用 `https://registry.npmmirror.com`。

## 许可证

MIT
