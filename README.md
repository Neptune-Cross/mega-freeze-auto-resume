# MEGA 下载冻结自动暂停恢复

这是一个 Tampermonkey / 油猴脚本：检测到 MEGA 传输列表里的下载任务状态变成“冻结”或 `Frozen` 时，自动点击“全部暂停”，等待 5 秒，再点击“全部继续”。

## 文件

- `mega-freeze-auto-resume.user.js`：油猴脚本本体。

## 安装

1. 打开 Tampermonkey 管理面板。
2. 新建脚本。
3. 复制 `mega-freeze-auto-resume.user.js` 的全部内容进去并保存。
4. 打开或刷新 `https://mega.nz/`，保持 MEGA 的传输面板可见。

## 使用说明

- 页面右下角会出现 `MEGA 冻结监控` 状态条。
- 点击状态条可以临时启用或暂停监控。
- 脚本只处理传输行状态文字为“冻结/Frozen”的下载任务。
- 脚本不会突破 MEGA 的流量限制；如果是真正的传输流量额度用完，它只能做暂停和继续尝试。

## 调试

在浏览器控制台可以查看：

```js
window.__megaFreezeAutoResume.state
```

也可以手动触发一次扫描：

```js
window.__megaFreezeAutoResume.scan()
```
