# MEGA 下载冻结/停滞自动暂停恢复

这是一个 Tampermonkey / 油猴脚本：检测到 MEGA 传输列表里的下载任务状态变成“冻结”或 `Frozen`，或者已下载数据连续 5 秒没有增长时，自动点击“全部暂停”，等待 5 秒，再点击“全部继续”。

## 文件

- `mega-freeze-auto-resume.user.js`：油猴脚本本体。

## 安装

1. 打开 Tampermonkey 管理面板。
2. 新建脚本。
3. 复制 `mega-freeze-auto-resume.user.js` 的全部内容进去并保存。
4. 打开或刷新 `https://mega.nz/`，保持 MEGA 的传输面板可见。

## 使用说明

- 页面右下角会出现 `MEGA 下载监控` 状态条。
- 点击状态条可以临时启用或暂停监控。
- 脚本会处理传输行状态文字为“冻结/Frozen”的下载任务。
- 脚本会从下载行的 `已下载 / 总大小` 文本里读取已下载数据；如果汇总值 5 秒没有增长，也会触发暂停和继续。
- 从暂停状态刚恢复后，停滞检测会先等待至少 10 秒；10 秒后如果仍然无进度，或仍处于暂停/可继续状态，会按恢复循环继续处理。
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

## 友链

- [linux.do](https://linux.do/)
