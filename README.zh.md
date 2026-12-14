# dsh-multihost

[English](README.md) | 中文

把多台主机的 dsh 整合进一个前端：本机 + 各远端的工作区/会话在同一个官方侧栏里，执行始终在远端。

## 界面预览

本机与远端的工作区按主机分组，统一在本机 dsh 前端显示和交互：

![官方侧栏：本机 / Studio / Office 三组工作区与会话](assets/screenshot-1.png)

在设置中可添加和管理远程主机：

![设置 → 远程主机：主机状态卡片与添加按钮](assets/screenshot-2.png)

## 适配版本

| 项 | 要求 |
| --- | --- |
| DeepSeek Harness（本机） | `>=0.3.0-0 <0.4.0-0` |
| 宿主形态 | DSH Desktop 与 `dsh web` |
| 远端 | 可直连主机上的 dsh `>=0.3.0-0 <0.4.0-0` |

## 安装

### 从插件市场

1. 先安装插件市场 dshmarket：**插件 → 添加插件**，填 `dshmarket`，点 **安装** 再 **立即启用**（命令行宿主也可 `dsh plugin --profile <宿主 profile> add dshmarket`，或从 GitHub 源 `github:dsh-market/dsh-market` 安装）
2. 打开 **插件 → 插件市场**（dsh 0.2.1+；更早版本在 **设置 → 插件市场**）
3. 搜索 `dsh-multihost` 并安装

### 从 GitHub 安装

1. 打开 DSH Desktop → 侧栏 **插件** → 右上 **添加插件**
2. 输入仓库地址 `https://github.com/observer130/dsh-multihost`，点 **安装**
3. 装完点 **立即启用**；侧栏出现按主机名分组的工作区（如「本机 / Studio / Office」）即已生效

### 从仓库目录（开发用）

1. 侧栏 **插件** → 右上 **添加插件**
2. 填本仓库的绝对路径
3. 装完点 **立即启用**

### 从旧名升级

包名由 `dsh-peerbar` 改为 `dsh-multihost`，版本从 0.1.0 重新起算。宿主按包名索引插件，不能原地升级：先在「插件」页删掉旧版，再用上面的仓库地址重装。Host 登记表首次运行会从 `~/.dsh/dsh-peerbar.json` 读回，之后写到 `~/.dsh/dsh-multihost.json`，令牌不用重新录。

## 使用

1. 远程主机上启动 dsh web，获取 URL 及访问令牌（启动时 URL 里 `?token=` 后面那串）
2. **设置 → 远程主机**，添加 Host：名称、地址（如 `https://dsh.example.com:3080`）、访问令牌
3. 远端用自签证书时勾上「跳过证书校验」（仅内网）

## 注意事项

- **会在远端执行写操作**：发消息、停止、改名、归档/置顶、分叉、新建/删除工作区等。
- **凭据只留在本机**：令牌与换来的 cookie 存在 `~/.dsh/dsh-multihost.json`（权限 0600），响应里不会回传明文
- **自签证书**：默认拒绝不受信任的证书。局域网自签需对该 Host 单独打开「跳过证书校验」，仅建议内网使用。
- **需要能直连**：不做中转、不做 NAT 穿透，只支持同网段或可直达的地址
