# 港区地磅的车组拼接和回皮凭据

纯合成地磅。axles 表两轴间距，direction 表实际过秤方向。coupling 指有效车头/板配置，tare 仅可据明确空载身份使用。 spacing 是各轴组从正向看见的间距签名，倒向把签名反过来。报告 rig 为该传感器采集时实际确认的挂接。maxWithGross 是车辆总重上限。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
